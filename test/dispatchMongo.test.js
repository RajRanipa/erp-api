import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import Campaign from '../models/Campaign.js';
import { campaignHighlight } from '../controllers/campaignController.js';
import inventoryRoutes from '../routes/inventoryRoutes.js';
import salesOrderRoutes from '../routes/salesOrderRoutes.js';
import dispatchRoutes from '../routes/dispatchRoutes.js';
import DispatchOrder, { DispatchSerialClaim } from '../models/DispatchOrder.js';
import InventoryLot from '../models/InventoryLot.js';
import InventorySerial from '../models/InventorySerial.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemMaster from '../models/ItemMaster.js';
import ItemClass from '../models/ItemClass.js';
import ItemFamily from '../models/ItemFamily.js';
import ManufacturingRecipe from '../models/ManufacturingRecipe.js';
import ProductionOrder from '../models/ProductionOrder.js';
import InventoryBalance from '../models/InventoryBalance.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import CampaignOperationEntry from '../models/CampaignOperationEntry.js';
import Party from '../models/Party.js';
import SalesOrder from '../models/SalesOrder.js';
import Membership from '../models/Membership.js';
import Role from '../models/Role.js';
import RefreshToken from '../models/RefreshToken.js';
import User from '../models/User.js';
import Warehouse from '../models/Warehouse.js';
import { cancelDispatch, captureScan, completeDispatch, createDispatch, dispatchAssignees, getDispatch, getDispatchLoadDetails, listDispatch, removeDispatchScan } from '../services/dispatchService.js';
import { inventorySerialDetails, listBlanketStockByPacking, listStock, postReceipt } from '../services/inventoryService.js';
import { assignSalesDispatch, cancelSalesOrder, createSalesOrder, findSalesCustomers, findSalesItems, getSalesOrder, listSalesOrders } from '../services/salesOrderService.js';
import { recordCampaignOperation, voidCampaignOperation } from '../services/campaignOperationsService.js';
import { generateInventorySerial } from '../utils/serialNumber.js';
import { mobilePushSettings, sendMobileTestAlert, sendOperationsPush } from '../services/mobilePushService.js';
import { getMobileOrderWork, markMobileOrderViewed } from '../services/mobileOrderWorkService.js';
import { salesDispatch } from '../services/salesSources.js';

const id = () => new mongoose.Types.ObjectId();

test('sales picker view grants sales staff catalog lookup without inventory lot access', () => {
  const [guard] = inventoryRoutes.stack.find(layer => layer.route?.path === '/stock').route.stack;
  const seen = (view, permissions) => {
    let code = 200;
    const res = { status(status) { code = status; return this; }, json() {} };
    guard.handle({ user: { permissions }, query: { view } }, res, () => {});
    return code;
  };
  assert.equal(seen('sales-picker', ['salesorders:submit']), 200);
  assert.equal(seen('packing', ['salesorders:submit']), 403);
  assert.equal(seen(undefined, ['salesorders:submit']), 403);
  assert.equal(seen('packing', ['inventory:read']), 200);
});

test('sales confirmation and dispatch are tenant-scoped and issue stock only on completion', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
  timeout: 120000,
}, async t => {
  // Fixed loopback target and an isolated database, never the ERP connection string.
  const dbName = `orient_dispatch_test_${id()}`;
  await mongoose.connect(`mongodb://127.0.0.1:28149/${dbName}?replicaSet=orient_dispatch_test`, {
    serverSelectionTimeoutMS: 5000,
  });
  const previousFcmProject = process.env.ERP_FCM_PROJECT_ID;
  // Exercise enqueue and registration without starting the sender or contacting Firebase.
  process.env.ERP_FCM_PROJECT_ID = 'erp-push-test';
  try {
    const pushEvents = mongoose.model('MobilePushEvent');
    await Promise.all([DispatchOrder.init(), DispatchSerialClaim.init(), InventoryTransaction.init(), SalesOrder.init(), Party.init(), pushEvents.init()]);
    const companyId = id();
    const warehouseId = id();
    const dispatcherId = id();
    const officeId = id();
    const roleId = id();
    const itemId = id();
    const itemClassId = id();
    const familyId = id();
    await Warehouse.create({ _id: warehouseId, companyId, name: 'Test', code: 'TEST' });
    await Role.collection.insertOne({ _id: roleId, companyId, key: 'dispatcher', status: 'active', permissions: ['dispatch:execute'] });
    await User.collection.insertOne({ _id: dispatcherId, email: 'dispatcher@example.test', fullName: 'Test Dispatcher', status: 'active', isVerified: true });
    const member = await Membership.collection.insertOne({ companyId, userId: dispatcherId, roleId, status: 'active' });
    const phoneOwner = { companyId, userId: dispatcherId, membershipId: member.insertedId, permissions: ['dispatch:execute'], tokenVersion: 0 };
    const refresh = 'test-refresh-cookie';
    const login = await RefreshToken.create({ companyId, userId: dispatcherId, membershipId: member.insertedId,
      token: refresh, expiresAt: new Date(Date.now() + 300000) });
    const token = 'local-test-push-installation-token';
    await assert.rejects(mobilePushSettings(phoneOwner, refresh, { token, sales: true, dispatch: true }), { statusCode: 403 });
    await assert.rejects(mobilePushSettings({ ...phoneOwner, companyId: id() }, refresh), { statusCode: 401 });
    await mobilePushSettings(phoneOwner, refresh, { token, sales: false, dispatch: true });
    const rotated = 'rotated-test-refresh-cookie';
    login.token = rotated;
    await login.save();
    await assert.rejects(mobilePushSettings(phoneOwner, refresh), { statusCode: 401 });
    assert.deepEqual(await mobilePushSettings(phoneOwner, rotated),
      { configured: true, sales: false, dispatch: true, operations: false, productionReports: false, orderCard: false });
    await mobilePushSettings(phoneOwner, rotated, null);
    assert.equal((await mobilePushSettings(phoneOwner, rotated)).dispatch, false);
    for (const [index, [key, permissions, company, status, userStatus, isVerified, membershipStatus, isOwner]] of [
      ['manager', ['dispatch:manage'], companyId, 'active', 'active', true, 'active', false],
      ['unverified', ['dispatch:execute'], companyId, 'active', 'active', false, 'active', false],
      ['inactive', ['dispatch:execute'], companyId, 'active', 'inactive', true, 'active', false],
      ['archived-role', ['dispatch:execute'], companyId, 'archived', 'active', true, 'active', false],
      ['disabled-membership', ['dispatch:execute'], companyId, 'active', 'active', true, 'disabled', false],
      ['other-company', ['dispatch:execute'], id(), 'active', 'active', true, 'active', false],
      ['full-access', ['dispatch:full'], companyId, 'active', 'active', true, 'active', false],
      ['owner', [], companyId, 'active', 'active', true, 'active', true],
    ].entries()) {
      const candidate = id();
      const candidateRole = id();
      await Role.collection.insertOne({ _id: candidateRole, companyId: company, key, status, permissions, isOwner });
      await User.collection.insertOne({ _id: candidate, fullName: key, email: `dispatcher${index}@example.test`, status: userStatus, isVerified });
      await Membership.collection.insertOne({ companyId: company, userId: candidate, roleId: candidateRole, status: membershipStatus });
    }
    assert.deepEqual((await dispatchAssignees(String(companyId))).map(user => user.name),
      ['Full-Access', 'Owner', 'Test Dispatcher']);
    await mobilePushSettings(phoneOwner, rotated, { token, sales: false, dispatch: true });
    const ownerUser = await User.findOne({ email: 'dispatcher7@example.test' }).lean();
    assert.equal(ownerUser.fullName, 'owner', 'presentation must not rewrite the legacy name');
    const ownerMember = await Membership.findOne({ companyId, userId: ownerUser._id }).lean();
    const owner = { companyId, userId: ownerUser._id, membershipId: ownerMember._id,
      isOwner: true, tokenVersion: 0 };
    const ownerRefresh = 'owner-refresh-for-local-test';
    const ownerDevice = 'owner-device-for-local-push-test';
    const ownerLogin = await RefreshToken.create({ companyId, userId: owner.userId, membershipId: owner.membershipId,
      token: ownerRefresh, expiresAt: new Date(Date.now() + 300000) });
    await mobilePushSettings(owner, ownerRefresh, { token: ownerDevice, sales: true, dispatch: true });
    const fakeMessages = [];
    for (const kind of ['sales', 'dispatch']) {
      assert.deepEqual(await sendMobileTestAlert(owner, kind, async message => fakeMessages.push(message)),
        { sent: 1, partial: false });
    }
    assert.deepEqual(fakeMessages.map(message => message.token), [ownerDevice, ownerDevice]);
    assert.deepEqual(fakeMessages.map(message => message.android.notification.icon),
      ['ic_erp_sales_notification', 'ic_erp_dispatch_notification']);
    assert.ok(fakeMessages.every(message => message.notification.title.startsWith('Test')));
    await mobilePushSettings(owner, ownerRefresh, { token: ownerDevice, sales: true, dispatch: true, orderCard: true });
    assert.equal((await mobilePushSettings(owner, ownerRefresh)).orderCard, true);
    await assert.rejects(mobilePushSettings(phoneOwner, rotated, { token, sales: false, dispatch: true, operations: true }),
      { statusCode: 403 });
    await mobilePushSettings(owner, ownerRefresh, { token: ownerDevice, sales: true, dispatch: true, operations: true, orderCard: true });
    await mobilePushSettings(owner, ownerRefresh, { token: ownerDevice, sales: true, dispatch: true, orderCard: true });
    assert.equal((await mobilePushSettings(owner, ownerRefresh)).operations, true, 'older clients preserve the new opt-in');
    const operationsCards = [];
    await sendOperationsPush({ _id: 'fixture:ops', companyId, source: 'gateway', title: 'Review', body: 'Check recovery.' },
      async message => operationsCards.push(message));
    assert.deepEqual(operationsCards.map(message => [message.token, message.data.kind]), [[ownerDevice, 'operations']]);
    const nativeCards = [];
    for (const kind of ['sales', 'dispatch']) {
      await sendMobileTestAlert(owner, kind, async message => nativeCards.push(message));
    }
    assert.deepEqual(nativeCards.map(message => message.data.kind), ['sales', 'dispatch']);
    for (const message of nativeCards) {
      assert.equal(message.token, ownerDevice);
      assert.equal(message.data.format, 'erp-order-card-v1');
      assert.equal(message.android.priority, 'HIGH');
      assert.equal(message.notification, undefined);
      assert.equal(message.android.notification, undefined);
      assert.match(message.data.title, /^Test/);
    }
    assert.equal(await pushEvents.countDocuments({ companyId }), 0);
    assert.equal(await DispatchOrder.countDocuments({ companyId }), 0);
    assert.equal(await SalesOrder.countDocuments({ companyId }), 0);
    await assert.rejects(sendMobileTestAlert(phoneOwner, 'dispatch', async () => assert.fail()), { statusCode: 403 });
    await ItemClass.create({ _id: itemClassId, companyId, code: 'FINISHED_GOOD', name: 'Finished Good' });
    await ItemFamily.collection.insertOne({ _id: familyId, companyId, itemClassId, code: 'BLANKET', name: 'Blanket' });
    await ItemMaster.collection.insertOne({ _id: itemId, companyId, itemClassId, familyId, sku: 'TEST-ROLL', name: 'Test roll',
      status: 'active', baseUom: 'roll', trackingPolicy: { serialTracked: true }, capabilities: { inventory: true, sellable: true },
      attributes: [{ code: 'classification_temperature', normalizedValue: '1260' }, { code: 'density', normalizedValue: '128' }],
      searchTokens: ['test', 'roll', '1260', '128', '3650', '610', '50'],
    });
    const actor = { companyId: String(companyId), userId: String(dispatcherId) };
    const office = { ...actor, userId: String(officeId) };
    const fixtureStart = new Date('2026-11-28T00:00:00.000Z');
    await Campaign.create({ companyId, name: 'Last finished', startDate: fixtureStart, endDate: fixtureStart, status: 'COMPLETED' });
    await Campaign.create({ companyId, name: 'Upcoming', startDate: new Date('2026-12-03T00:00:00.000Z'), status: 'PLANNED' });
    await Campaign.create({ companyId: id(), name: 'Other company', startDate: fixtureStart, status: 'RUNNING' });
    const highlight = async () => {
      let payload;
      await campaignHighlight({ user: actor }, { status(code) { assert.equal(code, 200); return this; }, json(body) { payload = body; } });
      return payload?.data;
    };
    assert.equal((await highlight()).name, 'Last finished');
    await Campaign.create({ companyId, name: 'On the line', startDate: fixtureStart, status: 'RUNNING' });
    assert.equal((await highlight()).name, 'On the line');
    const receipt = await postReceipt(actor.companyId, office.userId, {
      itemId, warehouseId, quantity: 2, unitCost: 10, lotNo: 'TEST-STOCK', idempotencyKey: 'fixture-stock',
    });
    const lotId = receipt.transaction.entries[0].lotId;
    await InventoryLot.updateOne({ _id: lotId }, { packingLabel: 'Plastic Bag' });
    assert.equal((await listStock(actor.companyId, { search: 'test 3650x610x50', temperature: '1260', itemClassId })).length, 1);
    assert.equal((await listStock(actor.companyId, { search: 'test', temperature: '1425', itemClassId })).length, 0);
    const serial = await InventorySerial.create({ companyId, itemId, lotId, warehouseId, serialNo: generateInventorySerial() });
    assert.equal((await inventorySerialDetails(String(companyId), serial.serialNo)).serialNo, serial.serialNo);
    await assert.rejects(inventorySerialDetails(String(id()), serial.serialNo), { code: 'SERIAL_NOT_FOUND' });
    const assign = (reference, lotNo) => createDispatch(office, {
      clientId: String(id()), warehouseId: String(warehouseId), assignedTo: actor.userId, reference, vehicleNo: 'TEST',
      lines: [{ itemId: String(itemId), quantity: 1, lotNo }],
    });
    const bad = await assign('Wrong lot', 'NONEXISTENT');
    assert.deepEqual((await getMobileOrderWork(phoneOwner)).dispatch, { unseen: 1, reviewed: 0 });
    assert.deepEqual(await markMobileOrderViewed(owner, 'dispatch', String(bad._id)), { recorded: false });
    assert.deepEqual((await getMobileOrderWork(phoneOwner)).dispatch, { unseen: 1, reviewed: 0 });
    await Promise.all([1, 2].map(() => markMobileOrderViewed(phoneOwner, 'dispatch', String(bad._id))));
    assert.deepEqual((await getMobileOrderWork(phoneOwner)).dispatch, { unseen: 0, reviewed: 1 });
    await assert.rejects(getDispatch({ ...actor, userId: String(id()) }, String(bad._id), false), { code: 'DISPATCH_NOT_FOUND' });
    await assert.rejects(completeDispatch(actor, String(bad._id)), { code: 'DISPATCH_INCOMPLETE' });
    await captureScan(actor, String(bad._id), serial.serialNo);
    await assert.rejects(completeDispatch(actor, String(bad._id)), { code: 'INSUFFICIENT_STOCK' });
    assert.equal((await DispatchSerialClaim.findById(serial._id)).state, 'RESERVED');
    assert.equal((await InventoryLot.findById(lotId)).onHandQuantity, 2);
    assert.equal((await DispatchOrder.findById(bad._id)).status, 'ASSIGNED');

    const good = await assign('Truck 1', 'TEST-STOCK');
    await assert.rejects(captureScan(actor, String(good._id), serial.serialNo), { code: 'SERIAL_RESERVED_ON_OTHER_DISPATCH' });
    await removeDispatchScan(actor, String(bad._id), serial.serialNo);
    assert.equal(await DispatchSerialClaim.countDocuments(), 0);

    const legacyScan = { serialId: serial._id, serialNo: serial.serialNo, itemId, scannedBy: dispatcherId };
    const old = await assign('Legacy duplicate', 'TEST-STOCK');
    await DispatchOrder.updateMany({ _id: { $in: [bad._id, old._id] } }, { $push: { scans: legacyScan } });
    assert.deepEqual((await getDispatchLoadDetails(actor, String(bad._id))).conflictingSerials, [serial.serialNo]);
    await assert.rejects(completeDispatch(actor, String(old._id)), { code: 'SERIAL_RESERVED_ON_OTHER_DISPATCH' });
    await assert.rejects(captureScan(actor, String(good._id), serial.serialNo), { code: 'SERIAL_RESERVED_ON_OTHER_DISPATCH' });
    await removeDispatchScan(actor, String(old._id), serial.serialNo);
    await removeDispatchScan(actor, String(bad._id), serial.serialNo);
    const load = await getDispatchLoadDetails(actor, String(good._id));
    assert.equal(load.lines[0].product.attributes[0].normalizedValue, '1260');
    assert.deepEqual(load.lines[0].packingLabels, ['Plastic Bag']);
    const officeLoad = await getDispatchLoadDetails(office, String(good._id), true);
    assert.deepEqual(officeLoad.lines[0].packingLabels, ['Plastic Bag']);
    await assert.rejects(getDispatchLoadDetails({ ...office, companyId: String(id()) }, String(good._id), true), { code: 'DISPATCH_NOT_FOUND' });
    const before = (await listDispatch(office, true)).find(row => row._id.equals(good._id));
    assert.equal(before.scanCount, 0);
    assert.equal('scans' in before, false);
    assert.deepEqual(await captureScan(actor, String(good._id), serial.serialNo, { summary: true }), { added: true, scanned: 1, required: 1 });
    assert.deepEqual(await captureScan(actor, String(good._id), serial.serialNo, { summary: true }), { added: false, scanned: 1, required: 1 });
    const after = (await listDispatch(office, true, 'ASSIGNED')).find(row => row._id.equals(good._id));
    assert.equal(after.scanCount, 1);
    assert.equal('scans' in after, false);
    const repeatScan = await captureScan(actor, String(good._id), serial.serialNo);
    assert.equal(repeatScan.scans.length, 1);
    const completed = await completeDispatch(actor, String(good._id));
    assert.equal(completed.status, 'COMPLETED');
    assert.equal(completed.scans[0].serialNo, serial.serialNo);
    assert.equal(completed.transactionIds.length, 1);
    assert.deepEqual((await getDispatchLoadDetails(actor, String(good._id))).lines[0].packingLabels, ['Plastic Bag']);
    await completeDispatch(actor, String(good._id));
    assert.equal((await InventoryLot.findById(lotId)).onHandQuantity, 1);
    assert.equal(await DispatchSerialClaim.countDocuments(), 1);
    assert.equal((await DispatchSerialClaim.findById(serial._id)).state, 'DISPATCHED');
    assert.equal(await InventoryTransaction.countDocuments({ referenceType: 'DISPATCH_ORDER' }), 1);
    await assert.rejects(captureScan(actor, String(bad._id), serial.serialNo), { code: 'SERIAL_ALREADY_DISPATCHED' });

    const seller = { companyId: String(companyId), userId: String(id()) };
    const saleInput = { clientId: String(id()), newCustomerName: 'Test [Customer]', requestedDispatchDate: '2026-12-05',
      transportName: 'Test transporter', vehicleNo: 'test-2', lines: [{ itemId: String(itemId), quantity: 1 }] };
    const held = await InventoryLot.create({ companyId, itemId, warehouseId, lotNo: 'HOLD-PACKING-TEST',
      qualityStatus: 'HOLD', onHandQuantity: 3, originalQuantity: 3, baseUom: 'roll' });
    await InventoryBalance.create({ companyId, itemId, warehouseId, lotId: held._id,
      qualityStatus: 'HOLD', onHand: 3, available: 0, baseUom: 'roll' });
    const inventoryPacking = await listBlanketStockByPacking(actor.companyId, { search: '1260 128' });
    assert.deepEqual(inventoryPacking.map(({ packing, onHand, available }) => ({ packing, onHand, available })), [
      { packing: 'Plastic Bag', onHand: 1, available: 1 },
    ]);
    const [pickerRow] = await findSalesItems(seller, '1260 128');
    assert.ok(pickerRow);
    assert.equal(String(pickerRow._id), String(itemId));
    assert.deepEqual(pickerRow.packingOptions, []);
    assert.equal('available' in pickerRow, false);
    assert.equal('packingStock' in pickerRow, false);
    assert.equal('packingLabels' in pickerRow, false);
    await ItemMaster.collection.updateOne({ _id: itemId }, { $unset: { searchTokens: '' } });
    const legacyProducts = await findSalesItems(seller, '1260°C roll');
    assert.equal(legacyProducts.length, 1);
    assert.equal(String(legacyProducts[0]._id), String(itemId));
    const unpacked = await InventoryLot.create({ companyId, itemId, warehouseId, lotNo: 'AVAILABLE-UNPACKED',
      onHandQuantity: 2, originalQuantity: 2, baseUom: 'roll' });
    const unpackedBalance = await InventoryBalance.create({ companyId, itemId, warehouseId, lotId: unpacked._id,
      onHand: 2, available: 2, baseUom: 'roll' });
    assert.equal((await findSalesItems(seller, '1260 128')).length, 1);
    await InventoryBalance.updateOne({ _id: unpackedBalance._id }, { available: 0 });
    const preview = await assign('Unrestricted packing');
    assert.deepEqual((await getDispatchLoadDetails(actor, String(preview._id))).lines[0].packingLabels, ['Plastic Bag']);
    assert.equal((await findSalesItems(seller, 'TEST-RO')).length, 1);
    assert.equal((await findSalesItems(seller, 'oll')).length, 1);
    assert.equal((await findSalesItems({ ...seller, companyId: String(id()) }, 'TEST-RO')).length, 0);
    await assert.rejects(createSalesOrder(seller, { ...saleInput, lines: [...saleInput.lines, ...saleInput.lines] }), { code: 'DUPLICATE_SALES_ITEM' });
    const sale = await createSalesOrder(seller, saleInput);
    assert.equal(sale.fulfillmentStatusAtSubmission, 'AVAILABLE');
    assert.equal(sale.lines[0].reservations[0].quantity, 1);
    assert.equal((await InventoryBalance.findOne({ lotId, available: 0 })).reserved, 1);
    const saleId = String(sale._id);
    assert.deepEqual((await getMobileOrderWork(owner)).sales, { unseen: 1, reviewed: 0 });
    assert.equal((await getMobileOrderWork(phoneOwner)).sales, null);
    await assert.rejects(markMobileOrderViewed(phoneOwner, 'sales', saleId), { statusCode: 403 });
    assert.deepEqual(await markMobileOrderViewed({ ...owner, companyId: id() }, 'sales', saleId), { recorded: false });
    assert.deepEqual(await markMobileOrderViewed(owner, 'sales', saleId), { recorded: true });
    assert.deepEqual((await getMobileOrderWork(owner)).sales, { unseen: 0, reviewed: 1 });
    assert.equal(String((await createSalesOrder(seller, saleInput))._id), saleId);
    assert.equal(await pushEvents.countDocuments({ kind: 'sales', companyId, orderId: saleId }), 1);
    assert.equal((await findSalesCustomers(seller, '[Customer]')).length, 1);
    assert.equal((await findSalesCustomers(seller, 'customer TEST')).length, 1);
    await Party.updateOne({ _id: sale.customerId }, { legalName: 'JNR Engineering Private Limited' });
    assert.equal((await findSalesCustomers(seller, 'jnr private')).length, 1);
    assert.equal(await Party.countDocuments({ companyId, status: 'inactive', lifecycleStage: 'ONBOARDING' }), 1);
    assert.equal((await listSalesOrders(seller, false, { awaiting: '1' })).orders.length, 1);
    assert.equal((await listSalesOrders(office, false)).orders.length, 0);
    await assert.rejects(createSalesOrder(seller, { ...saleInput, clientId: String(id()) }), { code: 'CUSTOMER_ALREADY_EXISTS' });
    await assert.rejects(getSalesOrder(office, saleId, false), { code: 'SALES_ORDER_NOT_FOUND' });
    await assert.rejects(getSalesOrder({ ...office, companyId: String(id()) }, saleId, true), { code: 'SALES_ORDER_NOT_FOUND' });
    const dispatchInput = { clientId: String(id()), warehouseId: String(warehouseId), assignedTo: actor.userId };
    await assert.rejects(assignSalesDispatch(office, saleId, dispatchInput), { code: 'CUSTOMER_SETUP_REQUIRED' });
    await Party.updateOne({ _id: sale.customerId }, { status: 'active', lifecycleStage: 'ACTIVE' });
    await assert.rejects(assignSalesDispatch(office, saleId, dispatchInput), { code: 'CUSTOMER_SETUP_REQUIRED' });
    await Party.updateOne({ _id: sale.customerId }, { 'addresses.primaryAddress.line1': 'Test Lane', 'addresses.primaryAddress.city': 'Test City' });
    const [salesLoad, sameLoad] = await Promise.all([
      assignSalesDispatch(office, saleId, dispatchInput),
      assignSalesDispatch(office, saleId, { ...dispatchInput, clientId: String(id()) }),
    ]);
    assert.equal(String(salesLoad._id), String(sameLoad._id));
    assert.equal(String(salesLoad.salesOrderId), saleId);
    assert.equal(salesLoad.salesOrderNumber, sale.number);
    assert.equal(salesLoad.customerName, 'Test [Customer]');
    assert.equal(String(salesLoad.lines[0].itemId), String(itemId));
    assert.equal(salesLoad.lines[0].quantity, 1);
    assert.match(salesLoad.notes, /Test transporter/);
    assert.equal((await InventoryLot.findById(lotId)).onHandQuantity, 1);
    assert.equal((await getSalesOrder(seller, saleId, false)).status, 'DISPATCH_ASSIGNED');
    assert.equal((await listSalesOrders(office, true, { awaiting: '1' })).orders.length, 0);
    assert.deepEqual((await getMobileOrderWork(owner)).sales, { unseen: 0, reviewed: 0 });
    await cancelDispatch(office, String(salesLoad._id));
    assert.equal((await getSalesOrder(seller, saleId, false)).status, 'CONFIRMED');
    await assert.rejects(assignSalesDispatch(office, saleId, { ...dispatchInput, clientId: String(salesLoad._id) }), { code: 'SALES_DISPATCH_CANCELLED' });
    const finalLoad = await assignSalesDispatch(office, saleId, { ...dispatchInput, clientId: String(id()) });
    assert.equal(await pushEvents.countDocuments({ kind: 'dispatch', companyId, orderId: finalLoad._id, assignee: dispatcherId }), 1);
    assert.notEqual(String(finalLoad._id), String(salesLoad._id));
    const finalSerial = await InventorySerial.create({ companyId, itemId, lotId, warehouseId, serialNo: generateInventorySerial() });
    const raceOrders = [await assign('Concurrent one'), await assign('Concurrent two')];
    const simultaneous = await Promise.allSettled(raceOrders.map(race => captureScan(actor, String(race._id), finalSerial.serialNo)));
    assert.equal(simultaneous.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(simultaneous.find(result => result.status === 'rejected').reason.code, 'SERIAL_RESERVED_ON_OTHER_DISPATCH');
    const winner = simultaneous.findIndex(result => result.status === 'fulfilled');
    assert.equal((await DispatchOrder.findById(raceOrders[1 - winner]._id)).scans.length, 0);
    await cancelDispatch(office, String(raceOrders[winner]._id));
    assert.equal(await DispatchSerialClaim.exists({ _id: finalSerial._id }), null);
    await captureScan(actor, String(finalLoad._id), finalSerial.serialNo);
    const beforeCompleted = (await getMobileOrderWork(phoneOwner)).dispatch;
    await markMobileOrderViewed(phoneOwner, 'dispatch', String(finalLoad._id));
    assert.equal((await InventoryLot.findById(lotId)).onHandQuantity, 1);
    await completeDispatch(actor, String(finalLoad._id));
    assert.deepEqual((await getMobileOrderWork(phoneOwner)).dispatch,
      { unseen: beforeCompleted.unseen - 1, reviewed: beforeCompleted.reviewed });
    assert.equal((await getSalesOrder(seller, saleId, false)).status, 'DISPATCHED');
    assert.equal((await InventoryLot.findById(lotId)).onHandQuantity, 0);
    assert.equal((await InventoryLot.findById(lotId)).reservedQuantity, 0);
    assert.equal((await SalesOrder.findById(saleId)).lines[0].reservations, undefined);
    assert.deepEqual((await findSalesItems(seller, 'Test roll')).map(row => row._id), [itemId]);
    const byProductClass = await ItemClass.create({ companyId, code: 'BY_PRODUCT', name: 'By-product' });
    const pickerItem = suffix => ({
      companyId, itemClassId, familyId, sku: `FUTURE-${suffix}`, name: `Future ${suffix}`,
      attributeFingerprint: `FUTURE-${suffix}`,
      status: 'active', baseUom: 'nos', capabilities: { inventory: true, sellable: true },
    });
    const futureItemId = id();
    await ItemMaster.collection.insertMany([
      { ...pickerItem('BOARD'), _id: futureItemId },
      { ...pickerItem('DRAFT'), status: 'draft' },
      { ...pickerItem('BYPRODUCT'), itemClassId: byProductClass._id },
      { ...pickerItem('INTERNAL'), capabilities: { inventory: true, sellable: false } },
    ]);
    assert.equal(await InventoryBalance.exists({ companyId, itemId: futureItemId }), null);
    assert.deepEqual((await findSalesItems(seller, 'FUTURE')).map(row => row._id), [futureItemId]);
    assert.deepEqual(await findSalesItems(seller, 'FUTURE', { includeUnserialized: false }), []);

    const pad = await SalesOrder.insertMany(Array.from({ length: 40 }, (_, index) => ({
      companyId, number: `PAGINATION-${index}`, customerId: sale.customerId,
      customerName: sale.customerName, createdBy: seller.userId, lines: sale.lines.map(line => ({
        ...line.toObject(), reservations: undefined,
      })),
    })));
    const first = await listSalesOrders(seller, false);
    assert.ok(first.orders.every(order => order.status === 'DISPATCHED' || order.fulfillmentStatus === 'NEEDS_PRODUCTION_PLANNING'));
    const second = await listSalesOrders(seller, false, { cursor: first.nextCursor });
    assert.equal(first.orders.length, 40);
    assert.equal(second.orders.length, 1);
    assert.equal(second.nextCursor, null);
    assert.equal(new Set([...first.orders, ...second.orders].map(row => String(row._id))).size, pad.length + 1);

    const futureSale = await createSalesOrder(seller, {
      clientId: String(id()), customerId: String(sale.customerId),
      lines: [{ itemId: String(futureItemId), quantity: 5 }],
    });
    const fulfillment = async () => (await getSalesOrder(seller, String(futureSale._id), false)).fulfillmentStatus;
    assert.equal(futureSale.fulfillmentStatusAtSubmission, 'NEEDS_PRODUCTION_PLANNING');
    assert.equal(futureSale.lines[0].fulfillmentStatusAtSubmission, 'NEEDS_PRODUCTION_PLANNING');
    const queued = await ProductionOrder.collection.insertOne({
      companyId, outputItemId: futureItemId, status: 'DRAFT', plannedQuantity: 4,
    });
    assert.equal(await fulfillment(), 'NEEDS_PRODUCTION_PLANNING');
    await ProductionOrder.collection.updateOne({ _id: queued.insertedId }, { $set: { plannedQuantity: 5 } });
    assert.equal(await fulfillment(), 'IN_PRODUCTION_QUEUE');
    await postReceipt(companyId, officeId, {
      itemId: futureItemId, warehouseId, quantity: 5, unitCost: 1, lotNo: 'FUTURE-BOARD', idempotencyKey: 'future-board',
    });
    assert.equal(await fulfillment(), 'AVAILABLE');
    assert.equal((await SalesOrder.findById(futureSale._id)).fulfillmentStatusAtSubmission, 'NEEDS_PRODUCTION_PLANNING');
    const contendForStock = () => createSalesOrder(seller, {
      clientId: String(id()), customerId: String(sale.customerId),
      lines: [{ itemId: String(futureItemId), quantity: 5 }],
    });
    const competing = await Promise.all([contendForStock(), contendForStock()]);
    const reservedOrders = competing.filter(order => order.lines[0].reservations?.length);
    assert.equal(reservedOrders.length, 1);
    const stock = await InventoryBalance.findOne({ itemId: futureItemId, warehouseId });
    assert.equal(stock.available, 0);
    assert.equal(stock.reserved, 5);
    await cancelSalesOrder(seller, String(reservedOrders[0]._id));
    const releasedStock = await InventoryBalance.findById(stock._id);
    assert.equal(releasedStock.available, 5);
    assert.equal(releasedStock.reserved, 0);

    const campaign = await Campaign.findOne({ companyId, status: 'RUNNING' });
    const bulkFamily = id();
    const etFamily = id();
    const bulkItem = id();
    const etItem = id();
    await ItemFamily.collection.insertMany([
      { _id: bulkFamily, companyId, itemClassId, code: 'BULK', name: 'Bulk Fibre', status: 'active' },
      { _id: etFamily, companyId, itemClassId: byProductClass._id, code: 'ET', name: 'ET', status: 'active' },
    ]);
    await ItemMaster.collection.insertMany([
      { _id: bulkItem, familyId: bulkFamily, sku: 'TEST-BULK', name: 'Test Bulk', baseUom: 'bag', catchUom: 'kg', catchMode: 'NOMINAL', nominalFactor: 20 },
      { _id: etItem, familyId: etFamily, itemClassId: byProductClass._id, sku: 'TEST-ET', name: 'Test ET', baseUom: 'kg', catchMode: 'NONE' },
    ].map(item => ({ companyId, itemClassId, ...item, status: 'active',
      trackingPolicy: { lotTracked: true, serialTracked: false },
      capabilities: { inventory: true, sellable: true, manufacturable: true },
      attributes: [{ code: 'classification_temperature', normalizedValue: '1260' }],
    })));
    await ManufacturingRecipe.create({ companyId, outputItemId: bulkItem, status: 'ACTIVE', outputUom: 'bag' });
    const bulkOutput = { type: 'OUTPUT', outputType: 'BULK', grade: '1260', itemId: String(bulkItem),
      warehouseId: String(warehouseId), reference: 'BULK-WEIGHING', quantity: 3, weightKg: 61 };
    await ProductionBlanketRoll.collection.insertOne({ companyId, campaign: campaign._id, recordId: 'PLC-BULK' });
    await assert.rejects(recordCampaignOperation(companyId, campaign._id, office.userId, 'plc-bulk', {
      ...bulkOutput, reference: 'PLC-BULK',
    }), { code: 'CAMPAIGN_OUTPUT_ALREADY_RECEIVED' });
    const bulk = await recordCampaignOperation(companyId, campaign._id, office.userId, 'bulk', bulkOutput);
    assert.equal(String((await recordCampaignOperation(companyId, campaign._id, office.userId, 'bulk', bulkOutput)).entryId), String(bulk.entryId));
    await assert.rejects(recordCampaignOperation(companyId, campaign._id, office.userId, 'second-bulk', bulkOutput),
      { code: 'CAMPAIGN_OUTPUT_ALREADY_RECEIVED' });
    const bulkEntry = await CampaignOperationEntry.findById(bulk.entryId).lean();
    const bulkReceipt = await InventoryTransaction.findById(bulkEntry.outputInventoryTransactionId).lean();
    assert.equal(bulkReceipt.entries[0].quantity, 3);
    assert.equal(bulkReceipt.entries[0].catchQuantity, 61);
    await assert.rejects(voidCampaignOperation(companyId, campaign._id, bulkEntry._id, office.userId, { reason: 'Test' }),
      { code: 'POSTED_OUTPUT_CANNOT_BE_VOIDED' });
    await recordCampaignOperation(companyId, campaign._id, office.userId, 'et', {
      ...bulkOutput, outputType: 'ET', itemId: String(etItem), reference: 'ET-WEIGHING', weightKg: 70,
    });
    const bulkSaleInput = { clientId: String(id()), customerId: String(sale.customerId), vehicleNo: 'TEST',
      lines: [{ itemId: String(bulkItem), quantity: 2 }, { itemId: String(etItem), quantity: 40.5 }] };
    await assert.rejects(createSalesOrder(seller, { ...bulkSaleInput, clientId: String(id()),
      lines: [{ itemId: String(bulkItem), quantity: 1.5 }],
    }), { code: 'WHOLE_UNIT_QUANTITY_REQUIRED' });
    const countedSale = await createSalesOrder(seller, bulkSaleInput);
    const countedDispatch = await assignSalesDispatch(office, String(countedSale._id), { ...dispatchInput, clientId: String(id()) });
    assert.equal(countedDispatch.lines.every(line => line.serialTracked === false), true);
    assert.equal((await InventoryLot.findById(bulkReceipt.entries[0].lotId)).onHandQuantity, 3);
    await assert.rejects(completeDispatch(actor, String(countedDispatch._id)), { code: 'DISPATCH_QUANTITIES_UNCONFIRMED' });
    await completeDispatch(actor, String(countedDispatch._id), { confirmUnserialized: true });
    await completeDispatch(actor, String(countedDispatch._id), { confirmUnserialized: true });
    assert.equal((await InventoryLot.findOne({ itemId: bulkItem, companyId })).onHandQuantity, 1);
    assert.equal((await InventoryLot.findOne({ itemId: etItem, companyId })).onHandQuantity, 29.5);
    const dispatchedSale = await getSalesOrder(seller, String(countedSale._id), false);
    assert.equal(dispatchedSale.status, 'DISPATCHED');
    assert.equal(dispatchedSale.dispatch.transactionIds.length, 2);

    await t.test('300 rolls over the office and warehouse HTTP APIs: 180 + 120; retries never double-issue', async t => {
      const previousSecret = process.env.JWT_ACCESS_SECRET;
      process.env.JWT_ACCESS_SECRET = randomUUID();
      const app = express();
      app.use(cookieParser(), express.json());
      app.use('/api/sales-orders', salesOrderRoutes);
      app.use('/api/dispatch', dispatchRoutes);
      const server = app.listen(0, '127.0.0.1');
      t.after(async () => {
        if (previousSecret == null) delete process.env.JWT_ACCESS_SECRET;
        else process.env.JWT_ACCESS_SECRET = previousSecret;
        await new Promise(resolve => server.close(resolve));
      });
      await once(server, 'listening');
      const apiFor = (user, session) => {
        const cookie = 'accessToken=' + jwt.sign({ userId: user.userId, companyId, sid: session._id },
          process.env.JWT_ACCESS_SECRET, { expiresIn: '5m' });
        return async (path, body) => {
          const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
            method: body === undefined ? 'GET' : 'POST', headers: { cookie, 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          const result = await response.json();
          if (!response.ok) throw Object.assign(new Error(result.message), { code: result.error?.code || result.code });
          return result.data;
        };
      };
      const officeApi = apiFor(owner, ownerLogin), warehouseApi = apiFor(phoneOwner, login);
      const roll = id();
      await ItemMaster.collection.insertOne({ ...pickerItem('TWO-TRUCKS'), _id: roll, baseUom: 'roll',
        trackingPolicy: { serialTracked: true }, name: 'Two-truck test blanket' });
      const receipt = await postReceipt(companyId, officeId, { itemId: roll, warehouseId,
        quantity: 300, unitCost: 10, lotNo: 'TWO-TRUCKS', idempotencyKey: 'two-truck-stock' });
      const lotId = receipt.transaction.entries[0].lotId;
      const labels = await InventorySerial.insertMany(Array.from({ length: 300 }, () =>
        ({ companyId, itemId: roll, lotId, warehouseId, serialNo: generateInventorySerial() })));
      const order = await officeApi('/api/sales-orders', { clientId: String(id()), customerId: String(sale.customerId),
        lines: [{ itemId: String(roll), quantity: 300 }] });
      const orderId = String(order._id);
      const input = (vehicleNo, quantity) => ({ ...dispatchInput, clientId: String(id()), vehicleNo,
        lines: [{ lineIndex: 0, quantity }] });
      const orderPath = '/api/sales-orders/' + orderId;
      const truckPath = truck => '/api/dispatch/mine/' + truck;
      const assignTruck = data => officeApi(orderPath + '/dispatch', data);
      const complete = truck => warehouseApi(truckPath(truck) + '/complete', {});
      const first = input('TRUCK-A', 180), second = input('TRUCK-B', 120);
      const firstLoad = await assignTruck(first);
      const one = String(firstLoad._id);
      assert.equal(String((await assignTruck(first))._id), one);
      await assert.rejects(assignTruck(input('TOO-MANY', 121)), { code: 'SALES_DISPATCH_QUANTITY_EXCEEDED' });
      const getProgress = async () => (await officeApi(orderPath)).lines[0];
      assert.equal((await getProgress()).assignableQuantity, 120);
      const target = async truck => (await warehouseApi(truckPath(truck))).lines[0].quantity;
      assert.equal(await target(one), 180);
      const scan = (truck, label) => warehouseApi(truckPath(truck) + '/scans?summary=1', { code: label.serialNo });
      for (const label of labels.slice(0, 180)) await scan(one, label);
      assert.deepEqual(await scan(one, labels[0]), { added: false, scanned: 180, required: 180 });
      const balance = async () => {
        const { onHand, reserved, available } = await InventoryBalance.findOne({ companyId, lotId }).lean();
        return [onHand, reserved, available];
      };
      assert.deepEqual(await balance(), [300, 300, 0], 'loading alone must not issue stock');
      await Promise.all([complete(one), complete(one)]);
      assert.deepEqual(await balance(), [120, 120, 0]);
      const partial = await officeApi(orderPath);
      assert.equal(partial.status, 'PARTIALLY_DISPATCHED');
      assert.equal(partial.lines[0].dispatchedQuantity, 180);
      assert.equal(partial.lines[0].remainingQuantity, 120);
      assert.equal(partial.lines[0].assignableQuantity, 120);
      const two = String((await assignTruck(second))._id);
      assert.notEqual(one, two);
      assert.equal(await target(two), 120);
      await assert.rejects(scan(two, labels[0]), { code: 'SERIAL_ALREADY_DISPATCHED' });
      await assert.rejects(complete(two), { code: 'DISPATCH_INCOMPLETE' });
      for (const label of labels.slice(180)) await scan(two, label);
      await complete(two);
      await complete(two);
      await complete(one);
      assert.equal(String((await assignTruck(second))._id), two);
      assert.deepEqual(await balance(), [0, 0, 0]);
      const finished = await officeApi(orderPath);
      assert.equal(finished.status, 'DISPATCHED');
      assert.equal(finished.lines[0].dispatchedQuantity, 300);
      assert.equal(finished.lines[0].remainingQuantity, 0);
      assert.equal(finished.lines[0].assignedQuantity, 0);
      assert.equal(finished.dispatches.length, 2);
      await assert.rejects(assignTruck(input('EXTRA', 1)), { code: 'SALES_DISPATCH_QUANTITY_EXCEEDED' });
      const issues = await InventoryTransaction.find({ companyId, type: 'ISSUE', referenceType: 'DISPATCH_ORDER',
        referenceId: { $in: [one, two] } }).lean();
      assert.deepEqual(issues.map(issue => [issue.referenceId, issue.entries[0].quantity]).sort(),
        [[one, 180], [two, 120]].sort());
      assert.equal(await DispatchSerialClaim.countDocuments({ companyId, orderId: { $in: [one, two] }, state: 'DISPATCHED' }), 300);
      assert.equal(await InventorySerial.countDocuments({ companyId, lotId, state: 'SOLD' }), 300);
      assert.equal((await salesDispatch(office, one)).lines[0].quantity, 180, 'earlier trucks remain billable');
      assert.equal((await salesDispatch(office, two)).lines[0].quantity, 120);
    });
  } finally {
    if (previousFcmProject === undefined) delete process.env.ERP_FCM_PROJECT_ID;
    else process.env.ERP_FCM_PROJECT_ID = previousFcmProject;
    await mongoose.disconnect();
  }
});
