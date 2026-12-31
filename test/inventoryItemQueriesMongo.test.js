import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { getInventoryStock } from '../controllers/inventoryController.js';
import { listMasterItems } from '../controllers/itemMasterController.js';
import { getBomItemOptions } from '../controllers/manufacturingController.js';
import Campaign from '../models/Campaign.js';
import Company from '../models/Company.js';
import InventoryBalance from '../models/InventoryBalance.js';
import InventoryCostBalance from '../models/InventoryCostBalance.js';
import InventoryLot from '../models/InventoryLot.js';
import InventorySerial from '../models/InventorySerial.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import DispatchOrder, { DispatchSerialClaim } from '../models/DispatchOrder.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import ItemAttributeDefinition from '../models/ItemAttributeDefinition.js';
import ItemClass from '../models/ItemClass.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import ManufacturingRecipe from '../models/ManufacturingRecipe.js';
import OperationsAlert from '../models/OperationsAlert.js';
import '../models/User.js';
import Warehouse from '../models/Warehouse.js';
import {
  inventorySerialDetails, inventorySummary, listBlanketStockByPacking,
  listSerials, listStock, postConversion, postIssue, postManualProductionReceipt, postReceipt, postReceiptInSession,
  rejectScannedRoll, runTransaction, scannedRollDetails, stockFilterOptions,
} from '../services/inventoryService.js';
import {
  getItemMasterEditContext, invalidateItemSetupCache, listItemMasterOptions,
  listItemMasters, listItemSetup, updateItemMaster,
} from '../services/itemMasterService.js';
import InventoryAlertCheck from '../models/InventoryAlertCheck.js';
import { processOneInventoryAlertCheck } from '../services/inventoryAlertWorker.js';
import { captureScan } from '../services/dispatchService.js';
import { generateInventorySerial } from '../utils/serialNumber.js';

const id = () => new mongoose.Types.ObjectId();
const insert = async (model, doc) => (await model.collection.insertOne(doc)).insertedId;

test('Inventory and Item Master read paths preserve their client contracts and avoid excess reads', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
  timeout: 30000,
}, async t => {
  // Fixed local test server and a fresh database. Never use the ERP URI.
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_inventory_reads_${id()}?replicaSet=orient_dispatch_test`, {
    serverSelectionTimeoutMS: 5000, monitorCommands: true,
  });
  try {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const companyId = id();
    const tenant = String(companyId); // Same type as authenticated HTTP requests.
    const otherCompany = id();
    await insert(Company, { _id: companyId, companyName: 'Live catalog manufacturer' });
    const warehouseId = await insert(Warehouse, { companyId, code: 'W1', name: 'Main', status: 'active' });
    const campaign = await Campaign.create({ companyId, name: 'Live campaign', startDate: '2026-12-10', status: 'RUNNING' });
    const itemClassId = await insert(ItemClass, { companyId, code: 'FINISHED_GOOD', name: 'Finished Good', status: 'active', capabilities: { inventory: true } });
    const temperature = await insert(ItemAttributeDefinition, {
      companyId, status: 'active', code: 'classification_temperature', label: 'Temperature', dataType: 'select',
      allowedValues: [{ value: '1260', label: '1260°C', active: true }],
    });
    const bagRefs = await ItemAttributeDefinition.collection.insertMany(['outer_bag', 'inner_bag'].map(code => ({
      companyId, status: 'active', code, label: code, dataType: 'reference', referenceFamilyCode: 'PLASTIC_BAG',
    })));
    const familyId = await insert(ItemFamily, {
      companyId, itemClassId, code: 'BLANKET', name: 'Blanket', status: 'active',
      capabilities: { inventory: true }, uomPolicy: { baseUom: 'roll' }, trackingPolicy: { serialTracked: true },
      attributeRules: [temperature, ...Object.values(bagRefs.insertedIds)].map((attributeId, displayOrder) => ({
        attributeId, displayOrder, required: displayOrder === 0, searchable: true, identity: displayOrder === 0,
      })),
    });
    const bagFamilyId = await insert(ItemFamily, { companyId, itemClassId, code: 'PLASTIC_BAG', name: 'Plastic Bag', status: 'active' });
    const bag = await insert(ItemMaster, {
      companyId, itemClassId, familyId: bagFamilyId, status: 'active', sku: 'BAG-01', name: 'Bag 1',
      attributeFingerprint: 'bag-1', baseUom: 'nos', searchTokens: ['bag'],
    });
    const attributes = [{ attributeId: temperature, code: 'classification_temperature', dataType: 'select',
      normalizedValue: '1260', displayValue: '1260°C', valueString: '1260' }];
    const roll = await insert(ItemMaster, {
      companyId, itemClassId, familyId, status: 'active', sku: 'ROLL-01', name: 'Ore Blanket',
      attributeFingerprint: 'roll-1', baseUom: 'roll', catchUom: 'kg', catchMode: 'MEASURED', attributes,
      searchTokens: ['ore', 'blanket', '1260'], trackingPolicy: { serialTracked: true },
      capabilities: { inventory: true, manufacturable: true },
      statusHistory: [{ from: 'approved', to: 'active', reason: 'Approved' }],
    });
    const lotId = await insert(InventoryLot, {
      companyId, itemId: roll, warehouseId, lotNo: 'LOT-PB', packingKey: 'PACK-BAG', packingLabel: 'Plastic Bag',
      packagingComponents: [{ itemId: bag, quantity: 1, uom: 'nos' }],
    });
    const updatedAt = new Date('2026-12-10T06:00:00Z');
    await insert(InventoryBalance, { companyId, itemId: roll, warehouseId, lotId,
      onHand: 4, reserved: 1, available: 3, catchOnHand: 19.125, qualityStatus: 'AVAILABLE', baseUom: 'roll', updatedAt });
    await insert(InventoryBalance, { companyId: otherCompany, itemId: roll, warehouseId, lotId,
      onHand: 999, available: 999, qualityStatus: 'AVAILABLE', baseUom: 'roll', updatedAt });
    await insert(InventoryCostBalance, { companyId, itemId: roll, quantity: 4, inventoryValue: 200 });
    await insert(InventoryCostBalance, { companyId: otherCompany, itemId: roll, quantity: 999, inventoryValue: 999 });
    const serialRecord = { companyId, itemId: roll, warehouseId, lotId, campaignId: campaign._id,
      state: 'AVAILABLE', qualityStatus: 'ACCEPTED', catchQuantity: 4.25, catchUom: 'kg', catchSource: 'PLC_PI',
      manufacturedAt: updatedAt, createdAt: updatedAt };
    const serial = generateInventorySerial();
    const legacySerial = generateInventorySerial();
    const savedSpecs = [{ code: 'density', label: 'Density', value: '128', unit: 'kg/m³' }];
    await insert(InventorySerial, { ...serialRecord, serialNo: serial, traceSnapshot: {
      manufacturerName: 'Saved manufacturer', productName: 'Saved blanket', sku: 'SAVED-ROLL',
      campaignName: 'Saved campaign', lotNo: 'SAVED-LOT', specifications: savedSpecs,
    } });
    await insert(InventorySerial, { ...serialRecord, serialNo: legacySerial });

    const events = [];
    const client = mongoose.connection.getClient();
    client.on('commandStarted', event => events.push(event));
    await t.test('serial detail uses one read with a snapshot and still resolves legacy details', async () => {
      events.length = 0;
      const actual = await inventorySerialDetails(tenant, serial);
      assert.deepEqual(events.filter(event => event.commandName === 'find').map(event => event.command.find), ['inventoryserials']);
      assert.deepEqual(actual, {
        valid: true, serialNo: serial, product: { name: 'Saved blanket', sku: 'SAVED-ROLL', specifications: savedSpecs },
        manufacturerName: 'Saved manufacturer', campaignName: 'Saved campaign', lotNo: 'SAVED-LOT',
        manufacturedAt: updatedAt, weight: 4.25, weightUom: 'kg', weightSource: 'PLC_PI', qualityStatus: 'ACCEPTED',
        lifecycleStatus: 'AVAILABLE', derivedFromAnotherSerial: false,
      });
      const legacy = await inventorySerialDetails(tenant, legacySerial);
      assert.equal(legacy.product.name, 'Ore Blanket');
      assert.equal(legacy.manufacturerName, 'Live catalog manufacturer');
      assert.equal(legacy.campaignName, 'Live campaign');
      assert.equal(legacy.lotNo, 'LOT-PB');
      assert.equal(legacy.product.specifications[0].value, '1260°C');
      await assert.rejects(inventorySerialDetails(String(otherCompany), serial), { code: 'SERIAL_NOT_FOUND' });
    });

    await t.test('stock, filters, serial list and packing keep their joined data and tenant scope', async () => {
      events.length = 0;
      const stock = await listStock(tenant, { itemId: String(roll), search: 'blanket', temperature: '1260' });
      assert.equal(events.some(event => event.commandName === 'distinct'), false);
      assert.equal(stock.length, 1);
      assert.equal(stock[0].itemId.familyId.code, 'BLANKET');
      assert.equal(stock[0].warehouseId.name, 'Main');
      assert.equal(stock[0].lotId.packagingComponents[0].itemId.sku, 'BAG-01');
      assert.deepEqual([stock[0].onHand, stock[0].available, stock[0].reserved, stock[0].catchOnHand], [4, 3, 1, 19.125]);
      events.length = 0;
      const options = await listStock(tenant, { itemId: String(roll), search: 'blanket', temperature: '1260', view: 'packing-options' });
      assert.deepEqual(options, [{
        _id: stock[0]._id, itemId: { _id: roll }, warehouseId: { _id: warehouseId },
        lotId: { _id: lotId, packingLabel: 'Plastic Bag', packingKey: 'PACK-BAG' },
        available: 3, baseUom: 'roll',
      }]);
      assert.equal(events.filter(event => event.command.find === 'itemfamilies').length, 0);
      const [lotChoice] = await listStock(tenant, { itemId: String(roll), view: 'lot-picker' });
      assert.equal(String(lotChoice._id), String(stock[0]._id));
      assert.equal(lotChoice.itemId.familyId.code, 'BLANKET');
      assert.equal(lotChoice.lotId.lotNo, stock[0].lotId.lotNo);
      assert.equal(lotChoice.qualityStatus, 'AVAILABLE');
      for (const field of ['available', 'onHand', 'reserved', 'catchOnHand']) {
        assert.equal(field in lotChoice, false);
      }
      const choppingQuery = { view: 'chopping-lots', familyCode: 'BLANKET', temperature: '1260', limit: 1 };
      const [choppingLot] = await listStock(tenant, choppingQuery);
      assert.deepEqual([choppingLot.lotId.lotNo, choppingLot.onHand, choppingLot.reserved], ['LOT-PB', 4, 1]);
      assert.deepEqual(await listStock(tenant, { ...choppingQuery, afterBalanceId: String(choppingLot._id) }), []);
      assert.deepEqual(await listStock(tenant, { itemId: String(roll), temperature: '1425' }), []);
      const grouped = await listBlanketStockByPacking(tenant, { qualityStatus: 'available' });
      assert.equal(grouped.length, 1);
      assert.deepEqual([grouped[0].item.sku, grouped[0].warehouse.code, grouped[0].packing, grouped[0].available],
        ['ROLL-01', 'W1', 'Plastic Bag', 3]);
      assert.deepEqual(await stockFilterOptions(tenant), {
        categories: [{ _id: itemClassId, code: 'FINISHED_GOOD', name: 'Finished Good' }],
        temperatures: [{ value: '1260', label: '1260°C' }], warehouseCount: 1,
      });
      const rows = await listSerials(tenant, { familyCode: 'blanket', sku: 'Ignored by family filter', packingKey: 'pack-bag', date: '2026-12-10' });
      assert.deepEqual(rows.map(row => row.serialNo), [serial, legacySerial]);
      assert.equal(rows[0].lotId.packagingComponents[0].itemId.name, 'Bag 1');
      events.length = 0;
      const registry = await listSerials(tenant, { familyCode: 'blanket', packingKey: 'pack-bag', date: '2026-12-10', view: 'registry' });
      assert.deepEqual(registry.map(row => row.serialNo), [serial, legacySerial]);
      assert.equal(registry[0].itemId.sku, rows[0].itemId.sku);
      assert.equal(registry[0].lotId.lotNo, rows[0].lotId.lotNo);
      assert.deepEqual(registry[0].traceSnapshot, rows[0].traceSnapshot);
      assert.equal(registry[0].campaignId.name, rows[0].campaignId.name);
      assert.equal(events.filter(event => event.command.find === 'warehouses').length, 0);
      assert.deepEqual(await inventorySummary(tenant), {
        stock: [{ _id: { qualityStatus: 'AVAILABLE', baseUom: 'roll' }, quantity: 4, available: 3, buckets: 1 }],
        inventoryValue: 200, stockedItems: 1,
      });
    });

    await t.test('catalog retains cursor metadata, relation fields, setup and reference options', async () => {
      const first = await listItemMasters(tenant, { limit: 1, status: 'active' });
      assert.deepEqual(first.meta, { limit: 1, hasMore: true, nextCursor: String(roll) });
      assert.equal(first.data[0].familyId.code, 'BLANKET');
      assert.equal(first.data[0].itemClassId.name, 'Finished Good');
      assert.equal(first.data[0].statusHistory[0].reason, 'Approved');
      assert.equal(first.data[0].searchTokens, undefined);
      const second = await listItemMasters(tenant, { limit: 1, cursor: first.meta.nextCursor });
      assert.equal(String(second.data[0]._id), String(bag));
      assert.deepEqual(second.meta, { limit: 1, hasMore: false, nextCursor: null });
      const filtered = await listItemMasters(tenant, { familyCode: 'blanket', search: 'blanket 1260', searchMode: 'picker' });
      assert.equal(filtered.data[0].attributes[0].displayValue, '1260°C');

      await listItemSetup(tenant); // Warm the shared tenant catalog before counting reference reads.
      events.length = 0;
      const context = await getItemMasterEditContext(tenant, roll);
      assert.equal(events.filter(event => event.command.find === 'itemfamilies').length, 1);
      assert.deepEqual(Object.keys(context.setup).sort(), ['attributes', 'classes', 'families']);
      assert.deepEqual(context.referenceOptions, {
        outer_bag: [{ value: bag, label: 'BAG-01 — Bag 1' }],
        inner_bag: [{ value: bag, label: 'BAG-01 — Bag 1' }],
      });
      assert.deepEqual(await listItemMasterOptions(tenant, { familyCode: 'plastic bag' }), context.referenceOptions.outer_bag);
      assert.equal((await listItemSetup(String(otherCompany))).families.length, 0);

      const draft = await insert(ItemMaster, { companyId, itemClassId, familyId, status: 'draft', sku: 'DRAFT',
        name: 'Draft', attributeFingerprint: 'draft-1', baseUom: 'roll', attributes });
      const updated = await updateItemMaster(tenant, draft, null, { name: 'Renamed Draft' });
      assert.equal(updated.name, 'Renamed Draft');
      assert.equal(updated.familyId.code, 'BLANKET');
      const search = await listItemMasters(tenant, { status: 'draft', searchMode: 'picker', search: 'renamed 1260' });
      assert.deepEqual(search.data.map(item => item.sku), ['FGBLRT0000000000000']);
    });

    await t.test('new indexes cut document scans for the same result pages', async () => {
      const count = 6000;
      const fixture = Array.from({ length: count }, (_, i) => {
        const time = new Date(updatedAt.getTime() + i * 1000);
        return { i, time, lotId: id() };
      });
      const quietWarehouse = id();
      const dateFrom = new Date('2026-12-12T00:00:00.000Z');
      const dateTo = new Date('2026-12-12T23:59:59.999Z');
      await InventoryBalance.collection.insertMany(fixture.map(({ i, time, lotId }) => ({
        companyId, itemId: roll, warehouseId: i % 200 === 0 ? quietWarehouse : warehouseId,
        lotId, onHand: i % 5 === 0 ? 1 : 0, updatedAt: time,
      })));
      await InventorySerial.collection.insertMany(fixture.map(({ i, time, lotId }) => ({
        companyId, itemId: roll, warehouseId, lotId, createdAt: time, manufacturedAt: i % 200 === 0 ? dateFrom : time,
        serialNo: `SYNTHETIC-${i}`,
      })));
      await InventorySerial.collection.insertMany(fixture.slice(0, 1500).map(({ i, time, lotId }) => ({
        companyId: otherCompany, itemId: roll, warehouseId, lotId, createdAt: time,
        manufacturedAt: dateFrom, serialNo: `SYNTHETIC-OTHER-${i}`,
      })));
      await ItemMaster.collection.insertMany(fixture.map(({ i }) => ({
        companyId, familyId, itemClassId, sku: `ITEM-${i}`, attributeFingerprint: `seed-${i}`,
        status: i < count / 5 ? 'active' : 'archived',
      })));
      const profiles = [
        ['Stock by lot', () => InventoryBalance.find({ companyId, onHand: { $gt: 0 } })
          .sort({ updatedAt: -1, _id: -1 }).limit(50), 'companyId_1'],
        ['Serial registry', () => InventorySerial.find({ companyId })
          .sort({ createdAt: 1, _id: 1 }).limit(500), 'companyId_1'],
        ['Stock in one warehouse', () => InventoryBalance.find({ companyId, warehouseId: quietWarehouse, onHand: { $gt: 0 } })
          .sort({ updatedAt: -1, _id: -1 }).limit(50), 'company_positive_stock_recent'],
        ['Serial manufacture-date filters', () => InventorySerial.find({ companyId, manufacturedAt: { $gte: dateFrom, $lte: dateTo } })
          .sort({ createdAt: 1, _id: 1 }).limit(50), 'manufacturedAt_1'],
        ['Active item picker', () => ItemMaster.find({ companyId, status: { $in: ['active'] } })
          .sort({ _id: -1 }).limit(36), 'companyId_1__id_-1'],
      ];
      for (const [label, query, previousIndex] of profiles) {
        const [before, after] = await Promise.all([
          query().hint(previousIndex).explain('executionStats'), query().explain('executionStats'),
        ]);
        assert.equal(after.executionStats.nReturned, before.executionStats.nReturned);
        assert.ok(after.executionStats.totalDocsExamined < before.executionStats.totalDocsExamined / 5,
          `${label} planner did not reduce examined documents`);
        const [beforeRows, afterRows] = await Promise.all([
          query().hint(previousIndex).select('_id').lean(), query().select('_id').lean(),
        ]);
        assert.deepEqual(afterRows, beforeRows);
        t.diagnostic(`${label}: docs examined ${before.executionStats.totalDocsExamined} → ${after.executionStats.totalDocsExamined}`);
      }
    });

    // Production receipts use the SKU's approved base bag and real packaging stock.
    const packagingClass = await insert(ItemClass, { companyId, code: 'PACKAGING', name: 'Packaging', status: 'active' });
    await ItemMaster.updateOne({ _id: bag }, { $set: { itemClassId: packagingClass, catchMode: 'NONE',
      'capabilities.inventory': true, 'capabilities.consumable': true } });
    await ManufacturingRecipe.create({ companyId, outputItemId: roll, status: 'ACTIVE', outputUom: 'roll',
      basisQuantity: 1, components: [{ itemId: bag, quantity: 1, uom: 'nos', stage: 'PACKING' }] });
    await t.test('catalog includes BOM status only for BOM readers', async () => {
      const res = { status() { return this; }, json(payload) { return payload; } };
      const query = { view: 'catalog', search: 'blanket', includeBomStatus: 'true' };
      for (const permission of ['bom:read', 'production:read']) {
        const { data } = await listMasterItems({ user: { companyId, permissions: ['items:read', permission] }, query }, res);
        const item = data.find(row => row.sku === 'ROLL-01');
        if (permission === 'bom:read') assert.equal(item.bomStatus, 'ACTIVE');
        else assert.equal(Object.hasOwn(item, 'bomStatus'), false);
      }
    });
    await t.test('BOM material and output pickers enforce eligible items', async () => {
      const res = { status() { return this; }, json(payload) { return payload; } };
      for (const [kind, expected] of [['output', roll], ['component', bag]]) {
        const query = { kind, status: 'archived', consumable: 'false', manufacturable: 'false', view: 'catalog' };
        const { data } = await getBomItemOptions({ user: { companyId }, query }, res);
        assert.deepEqual(data.map(row => row._id.toString()), [expected.toString()]);
      }
    });
    await postReceipt(tenant, null, { itemId: bag, warehouseId, quantity: 5, unitCost: 1,
      lotNo: 'PACKAGING-STOCK', idempotencyKey: 'packaging-stock' });

    await t.test('manual receipt reuses validated records and returns the original serial on retry', async () => {
      const input = {
        itemId: String(roll), warehouseId: String(warehouseId), campaignId: String(campaign._id),
        quantity: 1, unitCost: 50, catchQuantity: 4.25, receiptMode: 'PRODUCTION',
        manufacturedAt: updatedAt, manualReason: 'Local fixture', idempotencyKey: 'manual-fixture',
        units: [{ catchQuantity: 4.25, manufacturedAt: updatedAt }],
      };
      events.length = 0;
      const result = await postManualProductionReceipt(tenant, null, input);
      assert.equal(events.filter(event => event.command.find === 'warehouses').length, 1);
      assert.equal(events.filter(event => event.command.find === 'itemmasters'
        && String(event.command.filter._id) === String(roll)).length, 1);
      assert.equal(result.duplicate, false);
      assert.equal(result.serials[0].catchQuantity, 4.25);
      assert.equal(result.serials[0].traceSnapshot.productName, 'Ore Blanket');
      assert.equal(result.serials[0].qualityStatus, undefined);
      const replay = await postManualProductionReceipt(tenant, null, input);
      assert.equal(replay.duplicate, true);
      assert.equal(String(replay.transaction._id), String(result.transaction._id));
      assert.deepEqual(replay.serials, result.serials);
    });

    await t.test('scanned roll lookup is tenant scoped and rejection moves only a single unreserved unit', async () => {
      const receive = (lotNo, quantity = 1) => postManualProductionReceipt(tenant, null, {
        itemId: String(roll), warehouseId: String(warehouseId), campaignId: String(campaign._id),
        quantity, unitCost: 50, catchQuantity: quantity * 4.25, receiptMode: 'PRODUCTION',
        manufacturedAt: updatedAt, manualReason: 'Local fixture', idempotencyKey: `rejection-${lotNo}`,
        lotNo, units: Array.from({ length: quantity }, () => ({ catchQuantity: 4.25, manufacturedAt: updatedAt })),
      });
      const receipt = await receive('SCAN-LOT-ONE');
      const unit = receipt.serials[0];
      await insert(ProductionBlanketRoll, {
        companyId, campaign: campaign._id, gatewayId: 'fixture', recordId: 'fixture-roll-no-device', scaleNo: 2,
        at: updatedAt, inventorySerialNo: unit.serialNo, batchNo: 'B900', weightKg: 4.25, statusOk: true,
        inventoryStatus: 'POSTED', inventoryLastError: 'Internal fixture text must not appear in scan results',
      });
      const details = await scannedRollDetails(tenant, unit.serialNo, { canAdjust: true });
      assert.equal(details.product.name, 'Ore Blanket');
      assert.equal(details.warehouse.code, 'W1');
      assert.equal(details.production.batchNo, 'B900');
      assert.equal(details.production.inventoryLastError, undefined);
      assert.equal(details.lot.unitCost, undefined);
      assert.equal(details.actions.canReject, true, details.actions.rejectionUnavailableReason);
      assert.equal((await scannedRollDetails(tenant, unit.serialNo)).actions.canReject, false);
      await assert.rejects(scannedRollDetails(String(otherCompany), unit.serialNo), { code: 'SERIAL_NOT_FOUND' });
      await assert.rejects(rejectScannedRoll(String(otherCompany), null, { serialNo: unit.serialNo }), { code: 'SERIAL_NOT_FOUND' });
      const multi = await receive('SCAN-LOT-MULTI', 2);
      assert.equal((await scannedRollDetails(tenant, multi.serials[0].serialNo, { canAdjust: true })).actions.canReject, false);
      await assert.rejects(rejectScannedRoll(tenant, null, { serialNo: multi.serials[0].serialNo }), { code: 'SCANNED_ROLL_REJECTION_UNAVAILABLE' });

      await DispatchSerialClaim.create({ _id: unit._id, companyId, orderId: id(), state: 'RESERVED' });
      assert.equal((await scannedRollDetails(tenant, unit.serialNo, { canAdjust: true })).actions.canReject, false);
      await assert.rejects(rejectScannedRoll(tenant, null, { serialNo: unit.serialNo }), { code: 'SCANNED_ROLL_DISPATCH_RESERVED' });
      await DispatchSerialClaim.deleteOne({ _id: unit._id, companyId });
      const results = await Promise.all([
        rejectScannedRoll(tenant, null, { serialNo: unit.serialNo }),
        rejectScannedRoll(tenant, null, { serialNo: unit.serialNo }),
      ]);
      assert.deepEqual(results.map(result => result.duplicate).sort(), [false, true]);
      const updated = await scannedRollDetails(tenant, unit.serialNo, { canAdjust: true });
      assert.equal(updated.qualityStatus, 'REJECTED');
      assert.equal(updated.lot.qualityStatus, 'REJECTED');
      assert.equal(updated.actions.canReject, false);
      assert.equal(await InventoryTransaction.countDocuments({ companyId, referenceId: unit.serialNo }), 1);
      const balances = await InventoryBalance.find({ companyId, lotId: unit.lotId, onHand: { $gt: 0 } }).lean();
      assert.deepEqual(balances.map(row => [row.qualityStatus, row.onHand, row.catchOnHand]), [['REJECTED', 1, 4.25]]);

      const raceReceipt = await receive('SCAN-LOT-RACE');
      const raceUnit = raceReceipt.serials[0];
      const assignee = id();
      const dispatch = await DispatchOrder.create({ companyId, warehouseId, assignedTo: assignee,
        createdBy: assignee, reference: 'Race fixture', vehicleNo: 'TEST', lines: [{ itemId: roll, quantity: 1 }] });
      const race = await Promise.allSettled([
        captureScan({ companyId: tenant, userId: String(assignee) }, String(dispatch._id), raceUnit.serialNo),
        rejectScannedRoll(tenant, null, { serialNo: raceUnit.serialNo }),
      ]);
      assert.equal(race.filter(outcome => outcome.status === 'fulfilled').length, 1);
      if (race[0].status === 'fulfilled') assert.equal(race[1].reason.code, 'SCANNED_ROLL_DISPATCH_RESERVED');
      else assert.equal(race[0].reason.code, 'DISPATCH_SERIAL_NOT_FOUND');
    });

    await t.test('the low-stock check batches tenant and warehouse reads and keeps one alert per channel per item', async () => {
      await ItemMaster.updateMany({ _id: { $in: [bag, roll] } }, {
        $set: { minimumStock: 20000, 'capabilities.inventory': true },
      });
      const secondWarehouse = await insert(Warehouse, { companyId, code: 'W2', name: 'Packing', status: 'active' });
      const transaction = {
        companyId, transactionNo: 'MATERIAL-ISSUE',
        entries: [{ itemId: bag, warehouseId: secondWarehouse }, { itemId: roll, warehouseId }]
          .map(entry => ({ ...entry, direction: 'OUT', quantity: 1, qualityStatus: 'AVAILABLE', processStatus: 'AVAILABLE' })),
      };
      events.length = 0;
      const transactionId = await insert(InventoryTransaction, transaction);
      const enqueue = () => InventoryAlertCheck.create({
        _id: transactionId, companyId, queuedAt: updatedAt, nextAttemptAt: new Date(0),
      });
      await enqueue();
      assert.equal(await processOneInventoryAlertCheck(), true);
      assert.equal(events.filter(event => event.command.aggregate === 'inventorybalances').length, 1);
      assert.equal(events.filter(event => event.command.find === 'warehouses').length, 1);
      const notices = await OperationsAlert.find({ companyId, source: 'inventory' }).lean();
      assert.equal(notices.length, 4);
      for (const notice of notices) {
        if (notice.body.includes('BAG-01')) {
          assert.match(notice.body, /Warehouse: Packing/);
          assert.match(notice.body, /Available stock: 0 nos/);
        } else {
          assert.match(notice.body, /Warehouse: Main/);
          assert.match(notice.body, /ROLL-01/);
        }
      }
      await enqueue();
      assert.equal(await processOneInventoryAlertCheck(), true);
      assert.equal(await OperationsAlert.countDocuments({ companyId, source: 'inventory' }), 4);
    });

    await t.test('multi-line receipts reuse validated metadata and FIFO issues consume past the first MongoDB batch', async () => {
      const itemId = await insert(ItemMaster, {
        companyId, familyId: bagFamilyId, itemClassId, sku: 'BAG-FIFO', name: 'FIFO Bag',
        attributeFingerprint: 'bag-fifo', status: 'active', baseUom: 'nos', catchMode: 'NONE',
        capabilities: { inventory: true, consumable: true },
      });
      events.length = 0;
      await runTransaction(async session => {
        for (const line of ['a', 'b']) {
          await postReceiptInSession(tenant, null, {
            itemId, warehouseId, idempotencyKey: `multi-${line}`, lotNo: `MULTI-${line}`,
            quantity: 2, unitCost: 2,
          }, session);
        }
      });
      assert.equal(events.filter(event => event.command.find === 'itemmasters'
        && String(event.command.filter._id) === String(itemId)).length, 1);
      assert.equal(events.filter(event => event.command.find === 'warehouses').length, 1);

      const fifoLots = Array.from({ length: 36 }, (_, i) => ({
        _id: id(), companyId, itemId, warehouseId, lotNo: `OLDER-${i}`, bin: null,
        qualityStatus: 'AVAILABLE', processStatus: 'AVAILABLE', status: 'OPEN', receivedAt: updatedAt,
        originalQuantity: 1, onHandQuantity: 1, unitCost: 2, remainingValue: 2, baseUom: 'nos', __v: 0,
      }));
      await InventoryLot.collection.insertMany(fifoLots);
      await InventoryBalance.collection.insertMany(fifoLots.map(lot => ({
        companyId, itemId, warehouseId, lotId: lot._id, bin: null, baseUom: 'nos',
        qualityStatus: 'AVAILABLE', processStatus: 'AVAILABLE', onHand: 1, available: 1,
      })));
      await InventoryCostBalance.updateOne({ companyId, itemId }, {
        $inc: { quantity: fifoLots.length, inventoryValue: 2 * fifoLots.length },
      });
      const input = { itemId, warehouseId, idempotencyKey: 'fifo-issue', quantity: 33 };
      events.length = 0;
      const result = await postIssue(tenant, null, input);
      const allocations = result.transaction.entries[0].allocations;
      assert.deepEqual(allocations.map(lot => lot.lotNo), fifoLots.slice(0, 33).map(lot => lot.lotNo));
      assert.equal(result.transaction.entries[0].value, 66);
      assert.equal(events.filter(event => event.command.find === 'inventorycostbalances').length, 1);
      assert.ok(events.some(event => event.commandName === 'getMore' && event.command.collection === 'inventorylots'));
      const closed = await InventoryLot.find({ itemId, status: 'CLOSED' }).lean();
      assert.equal(closed.length, 33);
      assert.ok(closed.every(lot => lot.onHandQuantity === 0 && lot.remainingValue === 0 && lot.__v === 1));
      assert.equal((await InventoryCostBalance.findOne({ companyId, itemId })).inventoryValue, 14);
      assert.equal((await postIssue(tenant, null, input)).duplicate, true);
    });
    await t.test('NC chopping consumes exact scanned weights while preserving the legacy remainder', async () => {
      const rejectedItem = await insert(ItemMaster, {
        companyId, itemClassId, familyId, status: 'active', sku: 'NC-FIXTURE', name: 'NC Blanket',
        attributeFingerprint: 'nc-fixture', baseUom: 'roll', catchUom: 'kg', catchMode: 'MEASURED',
        trackingPolicy: { serialTracked: true }, capabilities: { inventory: true },
      });
      const outputItemId = await insert(ItemMaster, {
        companyId, itemClassId, familyId, status: 'active', sku: 'CHOP-FIXTURE', name: 'Chopped Fibre',
        attributeFingerprint: 'chop-fixture', baseUom: 'kg', capabilities: { inventory: true },
      });
      const lotNo = 'NC-MIXED';
      const base = {
        itemId: rejectedItem, warehouseId, lotNo,
        qualityStatus: 'REJECTED', processStatus: 'REJECTED',
      };
      const recorded = await postReceipt(companyId, null, {
        ...base, idempotencyKey: 'measured-nc-rolls', sourceType: 'MANUAL_RECEIPT',
        quantity: 3, unitCost: 1, manualReason: 'Test measurement', manufacturedAt: updatedAt,
        units: [5, 9, 16].map(catchQuantity => ({ catchQuantity })),
      });
      assert.deepEqual(recorded.serials, []);
      assert.equal(recorded.transaction.entries[0].catchQuantity, 30);
      // Existing rejected lots may carry serials from before NC receipts became lot-only.
      const legacySerials = await InventorySerial.insertMany([5, 9, 16].map(catchQuantity => ({
        companyId, itemId: rejectedItem, warehouseId, lotId: recorded.transaction.entries[0].lotId,
        serialNo: generateInventorySerial(), qualityStatus: 'REJECTED', catchQuantity, catchUom: 'kg', catchSource: 'MANUAL',
      })));
      await postReceipt(companyId, null, {
        ...base, idempotencyKey: 'lot-only-nc-rolls', sourceType: 'CAMPAIGN_OUTPUT',
        quantity: 2, unitCost: 1, catchQuantity: 14,
      });
      const chop = (idempotencyKey, quantity, serialNos) => postConversion(companyId, null, {
        idempotencyKey, referenceType: 'CHOPPING_BATCH', captureWeightYield: true,
        inputs: [{ ...base, quantity, serialNos }],
        outputs: [{ itemId: outputItemId, warehouseId, quantity: 1 }],
      }, { chopping: true });

      await assert.rejects(chop('too-many-legacy', 3), { code: 'NC_SERIAL_SCAN_REQUIRED' });
      const middleRoll = legacySerials.find(row => row.catchQuantity === 9);
      const exact = await chop('exact-nc-roll', 1, [middleRoll.serialNo]);
      assert.equal(exact.transaction.processMetrics.inputWeightKg, 9);
      assert.deepEqual(exact.transaction.entries[0].serialIds, [middleRoll._id]);
      assert.equal((await InventorySerial.findById(middleRoll._id)).state, 'CONSUMED');
      assert.equal((await chop('exact-nc-roll', 1, [middleRoll.serialNo])).duplicate, true);
      await assert.rejects(chop('second-use-of-same-roll', 1, [middleRoll.serialNo]), { code: 'NC_SERIAL_UNAVAILABLE' });

      assert.equal((await chop('only-legacy-remainder', 2)).transaction.processMetrics.inputWeightKg, 14);
      const remaining = await InventoryLot.findById(middleRoll.lotId).lean();
      assert.deepEqual([remaining.onHandQuantity, remaining.onHandCatchQuantity], [2, 21]);
      const lastSerials = legacySerials.filter(row => row.catchQuantity !== 9).map(row => row.serialNo);
      assert.equal((await chop('last-two-measured-rolls', 2, lastSerials)).transaction.processMetrics.inputWeightKg, 21);
      const closed = await InventoryLot.findById(middleRoll.lotId).lean();
      assert.deepEqual([closed.status, closed.onHandQuantity, closed.onHandCatchQuantity], ['CLOSED', 0, 0]);
    });
    await t.test('mobile roll totals merge specifications across all on-hand stock', async () => {
      const rollCompany = id();
      const family = id();
      const warehouse = id();
      const specs = (temperature, thickness) => Object.entries({
        classification_temperature: temperature, density: '128.0', length: 7300, width: 610, thickness,
      }).map(([code, normalizedValue]) => ({ code, normalizedValue }));
      const createRoll = (sku, attributes, options = {}) => insert(ItemMaster, {
        companyId: rollCompany, familyId: family, itemClassId, sku, name: sku,
        status: 'active', baseUom: 'roll', attributes, attributeFingerprint: sku, ...options,
      });
      const firstSku = await createRoll('TOTALS-25', specs('1260', '25'));
      const otherSku = await createRoll('TOTALS-25-B', specs('1260.0', 25), { status: 'archived' });
      const thinSku = await createRoll('TOTALS-8', specs(1260, 8));
      const lowTemperatureSku = await createRoll('TOTALS-LOW', specs(1100, 25));
      const missingSpecsSku = await createRoll('TOTALS-MISSING', specs(1260, 25).slice(0, -1));
      const otherCompanyItem = await createRoll('TOTALS-OTHER-COMPANY', specs(1425, 50), { companyId: otherCompany });
      const balance = (itemId, onHand, extra = {}) => ({
        companyId: rollCompany, itemId, warehouseId: warehouse, lotId: id(),
        baseUom: 'roll', onHand, available: onHand, qualityStatus: 'AVAILABLE', ...extra,
      });
      await InventoryBalance.collection.insertMany([
        ...Array.from({ length: 205 }, () => balance(firstSku, 1)),
        balance(firstSku, 3, { reserved: 3, available: 0 }),
        balance(otherSku, 2, { warehouseId: id(), qualityStatus: 'HOLD', available: 0 }),
        balance(otherSku, 1, { qualityStatus: 'REJECTED', available: 0 }),
        balance(otherSku, 4, { baseUom: 'rolls' }),
        balance(thinSku, 6),
        balance(lowTemperatureSku, 9),
        balance(missingSpecsSku, 8),
        balance(otherCompanyItem, 5),
        balance(firstSku, 999, { companyId: otherCompany }),
        balance(firstSku, 1000, { baseUom: 'kg' }),
      ]);

      events.length = 0;
      const reply = await getInventoryStock({
        user: { companyId: String(rollCompany) }, query: { view: 'roll-totals', limit: '1' },
      }, { status: code => ({ json: body => ({ code, body }) }) });
      assert.equal(reply.code, 200);
      assert.deepEqual(reply.body.data, {
        totalRolls: 243,
        unspecifiedRolls: 13,
        groups: [
          { temperature: 1100, density: 128, length: 7300, width: 610, thickness: 25, onHand: 9 },
          { temperature: 1260, density: 128, length: 7300, width: 610, thickness: 8, onHand: 6 },
          { temperature: 1260, density: 128, length: 7300, width: 610, thickness: 25, onHand: 215 },
        ],
      });
      assert.equal(events.filter(event => event.commandName === 'aggregate').length, 1);
      assert.equal(events.some(event => event.command.find === 'inventorylots'), false);
    });

    await t.test('mobile stock cards merge positive on-hand packing and keep rejected NC and other units distinct', async () => {
      const stockCompany = id();
      const main = id();
      const finished = await insert(ItemClass, { companyId: stockCompany, code: 'FINISHED_GOOD', name: 'Finished Good' });
      const packaging = await insert(ItemClass, { companyId: stockCompany, code: 'PACKAGING', name: 'Packaging' });
      const intermediate = await insert(ItemClass, { companyId: stockCompany, code: 'INTERMEDIATE', name: 'Intermediate' });
      const blankets = await insert(ItemFamily, { companyId: stockCompany, itemClassId: finished, code: 'BLANKET', name: 'Blanket' });
      const bags = await insert(ItemFamily, { companyId: stockCompany, itemClassId: packaging, code: 'PLASTIC_BAG', name: 'Plastic Bag' });
      const specs = thickness => Object.entries({
        classification_temperature: '1260.0', density: '128', length: 7300, width: 610, thickness,
      }).map(([code, normalizedValue]) => ({ code, normalizedValue }));
      const createStockItem = (sku, item = {}) => insert(ItemMaster, {
        companyId: stockCompany, itemClassId: finished, familyId: blankets, sku, name: 'Orwool Blanket',
        attributes: specs('8'), attributeFingerprint: sku, baseUom: 'roll', status: 'active', ...item,
      });
      const primary = await createStockItem('BLANKET-8');
      const legacy = await createStockItem('LEGACY-8', { name: 'ORWOOL  BLANKET', status: 'archived' });
      const thicker = await createStockItem('BLANKET-25', { attributes: specs(25) });
      const anotherClass = await createStockItem('INTERMEDIATE-8', { itemClassId: intermediate });
      const anotherProduct = await createStockItem('OTHER-8', { name: 'Ceramic Blanket' });
      const anotherGrade = await createStockItem('GRADE-8', { attributes: [
        ...specs(8), { code: 'product_grade', normalizedValue: 'premium', displayValue: 'Premium' },
      ] });
      const plasticBag = await createStockItem('PLASTIC-BAG', {
        itemClassId: packaging, familyId: bags, name: 'Plastic Bag', attributes: [], baseUom: 'nos',
      });
      const lot = (itemId, index, packingLabel, packingKey, warehouseId = main) => ({
        _id: id(), companyId: stockCompany, itemId, warehouseId, lotNo: `CARD-${index}`, packingLabel, packingKey,
      });
      const plasticLots = Array.from({ length: 201 }, (_, index) => lot(primary, index, 'Plastic Bag', 'PACK-A'));
      const reservedLot = lot(primary, 'reserved', 'plastic-bag', 'PACK-B');
      const wovenLot = lot(legacy, 'woven', 'Woven Sack', 'PACK-WOVEN', id());
      const cartonLot = lot(primary, 'carton', 'Carton', 'PACK-CARTON');
      const unpackedLot = lot(primary, 'unpacked', null, null);
      const ncLot = lot(primary, 'rejected', null, null);
      const ncLegacyLot = lot(primary, 'rejected-counted', null, null);
      const thickerLot = lot(thicker, 'thick', null, null);
      const emptyCartonLot = lot(thicker, 'empty-carton', 'Carton', 'PACK-CARTON');
      const emptyWovenLot = lot(thicker, 'empty-woven', 'Woven Sack', 'PACK-WOVEN');
      const legacyResidueLot = lot(primary, 'legacy-residue', 'Paper Sleeve', 'PACK-SLEEVE');
      const intermediateLot = lot(anotherClass, 'other-class', null, null);
      const productLot = lot(anotherProduct, 'other-product', null, null);
      const gradeLot = lot(anotherGrade, 'other-grade', null, null);
      const materialLot = lot(plasticBag, 'bag-item', null, null);
      await InventoryLot.collection.insertMany([
        ...plasticLots, reservedLot, wovenLot, cartonLot, unpackedLot, ncLot, ncLegacyLot,
        thickerLot, emptyCartonLot, emptyWovenLot, legacyResidueLot, intermediateLot, productLot, gradeLot, materialLot,
      ]);
      const balance = (row, onHand, fields = {}) => ({
        companyId: stockCompany, itemId: row.itemId, warehouseId: row.warehouseId, lotId: row._id,
        baseUom: 'roll', onHand, available: onHand, reserved: 0, qualityStatus: 'AVAILABLE', processStatus: 'AVAILABLE', ...fields,
      });
      const rejection = { qualityStatus: 'REJECTED', processStatus: 'REJECTED', available: 0 };
      await InventoryBalance.collection.insertMany([
        ...plasticLots.map(row => balance(row, 1)),
        balance(reservedLot, 3, { available: 0, reserved: 3 }),
        balance(wovenLot, 2, { available: 0, reserved: 2 }),
        balance(cartonLot, 4),
        balance(unpackedLot, 5, { qualityStatus: 'HOLD', available: 0 }),
        balance(ncLot, 8, { ...rejection, catchUom: 'kg', catchOnHand: 82.5 }),
        balance(ncLegacyLot, 9, { ...rejection, baseUom: 'nos' }),
        balance(thickerLot, 6),
        balance(emptyCartonLot, 0),
        balance(emptyWovenLot, 0),
        balance(legacyResidueLot, 0.0000001),
        balance(intermediateLot, 7),
        balance(productLot, 10),
        balance(gradeLot, 11),
        balance(materialLot, 38066, { baseUom: 'nos' }),
        balance(cartonLot, 99, { companyId: otherCompany }),
      ]);
      const reply = await getInventoryStock({
        user: { companyId: String(stockCompany) }, query: { view: 'stock-cards', limit: '1' },
      }, { status: code => ({ json: body => ({ code, body }) }) });
      assert.equal(reply.code, 200);
      const { groups } = reply.body.data;
      assert.equal(groups.length, 7);
      const packed = groups.find(row => row.skus.includes('BLANKET-8') && !row.isNc);
      const { id: groupId, ...packedStock } = packed;
      assert.ok(groupId);
      assert.deepEqual(packedStock, {
        name: 'Orwool Blanket', categoryId: String(finished), categoryName: 'Finished Good', familyCode: 'BLANKET',
        skus: ['BLANKET-8', 'LEGACY-8'], isNc: false, unit: 'roll',
        productGrade: null,
        temperature: 1260, density: 128, length: 7300, width: 610, thickness: 8,
        onHand: 215, available: 205, reserved: 5,
        packing: [
          { label: 'Box', onHand: 4, available: 4 },
          { label: 'Plastic Bag', onHand: 204, available: 201 },
          { label: 'Unpacked', onHand: 5, available: 0 },
          { label: 'Woven Bag', onHand: 2, available: 0 },
        ],
      });
      const nc = groups.find(row => row.isNc);
      assert.deepEqual([nc.unit, nc.onHand, nc.available, nc.onHandWeightKg], ['roll', 17, 0, null]);
      await InventoryBalance.updateOne({ companyId: stockCompany, lotId: ncLegacyLot._id },
        { $set: { catchUom: 'kg', catchOnHand: 110 } });
      const weighed = await getInventoryStock({
        user: { companyId: String(stockCompany) }, query: { view: 'stock-cards' },
      }, { status: code => ({ json: body => ({ code, body }) }) });
      assert.equal(weighed.body.data.groups.find(row => row.isNc).onHandWeightKg, 192.5);
      const thickStock = groups.find(row => row.thickness === 25);
      assert.equal(thickStock.onHand, 6);
      assert.deepEqual(thickStock.packing, [{ label: 'Unpacked', onHand: 6, available: 6 }]);
      assert.equal(groups.find(row => row.categoryName === 'Intermediate').onHand, 7);
      assert.equal(groups.find(row => row.name === 'Ceramic Blanket').onHand, 10);
      assert.equal(groups.find(row => row.productGrade === 'Premium').onHand, 11);
      const material = groups.find(row => row.name === 'Plastic Bag');
      assert.deepEqual([material.categoryName, material.unit, material.onHand, material.temperature], ['Packaging', 'nos', 38066, null]);
    });
  } finally {
    invalidateItemSetupCache();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
