import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import Campaign from '../models/Campaign.js';
import Company from '../models/Company.js';
import InventoryBalance from '../models/InventoryBalance.js';
import InventoryCostBalance from '../models/InventoryCostBalance.js';
import InventoryLot from '../models/InventoryLot.js';
import InventorySerial from '../models/InventorySerial.js';
import ItemAttributeDefinition from '../models/ItemAttributeDefinition.js';
import ItemClass from '../models/ItemClass.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import '../models/User.js';
import Warehouse from '../models/Warehouse.js';
import {
  inventorySerialDetails, inventorySummary, listBlanketStockByPacking,
  listSerials, listStock, postManualProductionReceipt, stockFilterOptions,
} from '../services/inventoryService.js';
import {
  getItemMasterEditContext, invalidateItemSetupCache, listItemMasterOptions,
  listItemMasters, listItemSetup, updateItemMaster,
} from '../services/itemMasterService.js';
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
      assert.deepEqual(search.data.map(item => item.sku), ['DRAFT']);
    });

    await t.test('new indexes cut document scans for the same result pages', async () => {
      const count = 6000;
      const fixture = Array.from({ length: count }, (_, i) => {
        const time = new Date(updatedAt.getTime() + i * 1000);
        return { i, time, lotId: id() };
      });
      await InventoryBalance.collection.insertMany(fixture.map(({ i, time, lotId }) => ({
        companyId, itemId: roll, warehouseId, lotId, onHand: i % 5 === 0 ? 1 : 0, updatedAt: time,
      })));
      await InventorySerial.collection.insertMany(fixture.map(({ i, time, lotId }) => ({
        companyId, itemId: roll, warehouseId, lotId, createdAt: time,
        serialNo: `SYNTHETIC-${i}`,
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
  } finally {
    invalidateItemSetupCache();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
