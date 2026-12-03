import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import DispatchOrder, { DispatchSerialClaim } from '../models/DispatchOrder.js';
import InventoryLot from '../models/InventoryLot.js';
import InventorySerial from '../models/InventorySerial.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemMaster from '../models/ItemMaster.js';
import Membership from '../models/Membership.js';
import Role from '../models/Role.js';
import User from '../models/User.js';
import Warehouse from '../models/Warehouse.js';
import { captureScan, completeDispatch, createDispatch, dispatchAssignees, getDispatch } from '../services/dispatchService.js';
import { postReceipt } from '../services/inventoryService.js';
import { generateInventorySerial } from '../utils/serialNumber.js';

const id = () => new mongoose.Types.ObjectId();

test('dispatch rolls back a rejected load and posts a complete load exactly once', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
  timeout: 20000,
}, async () => {
  // Fixed loopback target and an isolated database, never the ERP connection string.
  const dbName = `orient_dispatch_test_${id()}`;
  await mongoose.connect(`mongodb://127.0.0.1:28149/${dbName}?replicaSet=orient_dispatch_test`, {
    serverSelectionTimeoutMS: 5000,
  });
  try {
    await Promise.all([DispatchOrder.init(), DispatchSerialClaim.init(), InventoryTransaction.init()]);
    const companyId = id();
    const warehouseId = id();
    const dispatcherId = id();
    const officeId = id();
    const roleId = id();
    const itemId = id();
    await Warehouse.create({ _id: warehouseId, companyId, name: 'Test', code: 'TEST' });
    await Role.collection.insertOne({ _id: roleId, companyId, key: 'dispatcher', status: 'active', permissions: ['dispatch:execute'] });
    await User.collection.insertOne({ _id: dispatcherId, email: 'dispatcher@example.test', fullName: 'Test Dispatcher', status: 'active', isVerified: true });
    await Membership.collection.insertOne({ companyId, userId: dispatcherId, roleId, status: 'active' });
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
      ['full-access', 'owner', 'Test Dispatcher']);
    await ItemMaster.collection.insertOne({ _id: itemId, companyId, sku: 'TEST-ROLL', name: 'Test roll',
      status: 'active', baseUom: 'roll', trackingPolicy: { serialTracked: true }, capabilities: { inventory: true } });
    const actor = { companyId: String(companyId), userId: String(dispatcherId) };
    const office = { ...actor, userId: String(officeId) };
    const receipt = await postReceipt(actor.companyId, office.userId, {
      itemId, warehouseId, quantity: 2, unitCost: 10, lotNo: 'TEST-STOCK', idempotencyKey: 'fixture-stock',
    });
    const lotId = receipt.transaction.entries[0].lotId;
    const serial = await InventorySerial.create({ companyId, itemId, lotId, warehouseId, serialNo: generateInventorySerial() });
    const assign = (reference, lotNo) => createDispatch(office, {
      clientId: String(id()), warehouseId: String(warehouseId), assignedTo: actor.userId, reference, vehicleNo: 'TEST',
      lines: [{ itemId: String(itemId), quantity: 1, lotNo }],
    });
    const bad = await assign('Wrong lot', 'NONEXISTENT');
    await assert.rejects(getDispatch({ ...actor, userId: String(id()) }, String(bad._id), false), { code: 'DISPATCH_NOT_FOUND' });
    await assert.rejects(completeDispatch(actor, String(bad._id)), { code: 'DISPATCH_INCOMPLETE' });
    await captureScan(actor, String(bad._id), serial.serialNo);
    await assert.rejects(completeDispatch(actor, String(bad._id)), { code: 'INSUFFICIENT_STOCK' });
    assert.equal(await DispatchSerialClaim.countDocuments(), 0);
    assert.equal((await InventoryLot.findById(lotId)).onHandQuantity, 2);
    assert.equal((await DispatchOrder.findById(bad._id)).status, 'ASSIGNED');

    const good = await assign('Truck 1', 'TEST-STOCK');
    await captureScan(actor, String(good._id), serial.serialNo);
    const repeatScan = await captureScan(actor, String(good._id), serial.serialNo);
    assert.equal(repeatScan.scans.length, 1);
    const completed = await completeDispatch(actor, String(good._id));
    assert.equal(completed.status, 'COMPLETED');
    assert.equal(completed.scans[0].serialNo, serial.serialNo);
    assert.equal(completed.transactionIds.length, 1);
    await completeDispatch(actor, String(good._id));
    assert.equal((await InventoryLot.findById(lotId)).onHandQuantity, 1);
    assert.equal(await DispatchSerialClaim.countDocuments(), 1);
    assert.equal(await InventoryTransaction.countDocuments({ referenceType: 'DISPATCH_ORDER' }), 1);
    await assert.rejects(completeDispatch(actor, String(bad._id)), { code: 'SERIAL_ALREADY_DISPATCHED' });
  } finally {
    await mongoose.disconnect();
  }
});
