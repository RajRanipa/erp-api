import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import Campaign from '../models/Campaign.js';
import CampaignOperationEntry from '../models/CampaignOperationEntry.js';
import InventoryBalance from '../models/InventoryBalance.js';
import InventoryLot from '../models/InventoryLot.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemClass from '../models/ItemClass.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import ManufacturingRecipe from '../models/ManufacturingRecipe.js';
import ProductionOrder from '../models/ProductionOrder.js';
import Warehouse from '../models/Warehouse.js';
import { getCampaignOperations, recordCampaignOperation } from '../services/campaignOperationsService.js';
import { postReceipt } from '../services/inventoryService.js';
import { listProductionOrders, releaseProductionOrder } from '../services/manufacturingService.js';

const id = () => new mongoose.Types.ObjectId();
const insert = async (model, row) => (await model.collection.insertOne(row)).insertedId;

test('manual Module Strip receipts allocate protective packing or reserve an exact direct handoff', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 30000,
}, async () => {
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_strip_${id()}?replicaSet=orient_dispatch_test`, {
    serverSelectionTimeoutMS: 5000,
  });
  try {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const companyId = id();
    const operatorId = id();
    const warehouseId = await insert(Warehouse, { companyId, code: 'W1', name: 'Main', status: 'active' });
    const bagWarehouseId = await insert(Warehouse, { companyId, code: 'W2', name: 'Packaging', status: 'active' });
    const { _id: campaignId } = await Campaign.create({
      companyId, name: 'Strip campaign', startDate: new Date('2025-01-01T00:00:00Z'), status: 'RUNNING',
    });
    const makeFamily = async (code, classCode) => {
      const itemClassId = await insert(ItemClass, { companyId, code: classCode, name: classCode, status: 'active' });
      const familyId = await insert(ItemFamily, { companyId, itemClassId, code, name: code, status: 'active' });
      return { itemClassId, familyId };
    };
    const temperature = [{ code: 'classification_temperature', normalizedValue: '1260' }];
    const strip = await insert(ItemMaster, {
      companyId, ...await makeFamily('MODULE_STRIP', 'INTERMEDIATE'), sku: 'STRIP-1', name: 'Module Strip', status: 'active',
      attributes: temperature, baseUom: 'nos', catchUom: 'kg', catchMode: 'MEASURED', attributeFingerprint: 'strip-1',
      capabilities: { inventory: true, manufacturable: true, consumable: true },
    });
    const module = await insert(ItemMaster, {
      companyId, ...await makeFamily('MODULE', 'FINISHED_GOOD'), sku: 'MODULE-1', name: 'Module', status: 'active',
      attributes: temperature, baseUom: 'nos', attributeFingerprint: 'module-1',
      capabilities: { inventory: true, manufacturable: true },
    });
    const bag = await insert(ItemMaster, {
      companyId, ...await makeFamily('PLASTIC_BAG', 'PACKAGING'), sku: 'BAG-1', name: 'Plastic Bag', status: 'active',
      baseUom: 'nos', attributeFingerprint: 'bag-1', capabilities: { inventory: true, consumable: true },
    });
    const recipe = await ManufacturingRecipe.create({
      companyId, outputItemId: module, outputUom: 'nos', status: 'ACTIVE',
      components: [{ itemId: strip, quantity: 1, uom: 'nos' }],
    });
    const orderId = await insert(ProductionOrder, {
      companyId, orderNo: 'MO-1', outputItemId: module, sourceWarehouseId: warehouseId, outputWarehouseId: warehouseId,
      recipeId: recipe._id, recipeRevision: recipe.revision, plannedQuantity: 10, outputUom: 'nos', status: 'DRAFT', __v: 0,
      materials: [{ itemId: strip, plannedQuantity: 10, stage: 'RELEASE', uom: 'nos' }],
    });
    await postReceipt(companyId, operatorId, {
      itemId: bag, warehouseId: bagWarehouseId, quantity: 5, unitCost: 2, idempotencyKey: 'bags-opening',
    });
    const defaults = {
      type: 'OUTPUT', outputType: 'MODULE_STRIP', grade: '1260', itemId: String(strip), warehouseId: String(warehouseId),
      at: new Date(Date.now() - 1000).toISOString(), quantity: 4, weightKg: 24,
    };
    const stocked = {
      ...defaults, reference: 'STRIP-STOCK', stripDisposition: 'STOCK', packagingItemId: String(bag),
      packagingWarehouseId: String(bagWarehouseId), packagingQuantity: 2,
    };
    const direct = { ...defaults, reference: 'STRIP-WIP', stripDisposition: 'DIRECT_WIP', productionOrderId: String(orderId) };

    const operations = await getCampaignOperations(companyId, campaignId, { view: 'log' });
    assert.deepEqual(operations.options.stripPackagingItems.map(row => String(row._id)), [String(bag)]);
    await assert.rejects(recordCampaignOperation(companyId, campaignId, operatorId, 'wrong-kind', {
      ...stocked, outputType: 'ET',
    }), error => error.code === 'INVALID_MODULE_STRIP_ROUTE' || error.code === 'OUTPUT_ITEM_MISMATCH');

    const stockWrite = await recordCampaignOperation(companyId, campaignId, operatorId, 'stocked', stocked);
    const stockRetry = await recordCampaignOperation(companyId, campaignId, operatorId, 'stocked', stocked);
    assert.equal(String(stockRetry.entryId), String(stockWrite.entryId));
    const stockEntry = await CampaignOperationEntry.findById(stockWrite.entryId).lean();
    const stockLot = await InventoryLot.findById(stockEntry.outputInventoryLotId).lean();
    const packingIssue = await InventoryTransaction.findById(stockEntry.outputPackagingInventoryTransactionId).lean();
    assert.equal(stockLot.processStatus, 'PACKED');
    assert.equal(stockLot.qualityStatus, 'AVAILABLE');
    assert.equal(stockLot.onHandCatchQuantity, 24);
    assert.equal(stockLot.unitCost, 1);
    assert.equal(stockLot.packagingComponents[0].quantity, 0.5);
    assert.equal(packingIssue.entries[0].quantity, 2);
    assert.equal((await InventoryBalance.findOne({ companyId, itemId: bag }).lean()).available, 3);

    const wipWrite = await recordCampaignOperation(companyId, campaignId, operatorId, 'direct', direct);
    const wipRetry = await recordCampaignOperation(companyId, campaignId, operatorId, 'direct', direct);
    assert.equal(String(wipRetry.entryId), String(wipWrite.entryId));
    assert.equal((await ProductionOrder.findById(orderId).lean()).__v, 1);
    const wipEntry = await CampaignOperationEntry.findById(wipWrite.entryId).lean();
    const wipLot = await InventoryLot.findById(wipEntry.outputInventoryLotId).lean();
    assert.equal(String(wipEntry.productionOrderId), String(orderId));
    assert.equal(wipLot.qualityStatus, 'HOLD');
    assert.equal(wipLot.originalQuantity, 4);
    assert.equal(wipLot.originalCatchQuantity, 24);
    assert.equal((await InventoryBalance.findOne({ lotId: wipLot._id }).lean()).available, 0);
    assert.equal((await InventoryBalance.findOne({ companyId, itemId: bag }).lean()).available, 3);

    await assert.rejects(recordCampaignOperation(companyId, campaignId, operatorId, 'overbooked', {
      ...direct, reference: 'STRIP-WIP-OVER', quantity: 7,
    }), error => error.code === 'MODULE_STRIP_ORDER_QUANTITY_EXCEEDED');
    await assert.rejects(recordCampaignOperation(companyId, campaignId, operatorId, 'short-packaging', {
      ...stocked, reference: 'STRIP-STOCK-NEEDS-BAGS', packagingQuantity: 4,
    }), error => error.code === 'INSUFFICIENT_COST_BALANCE');
    assert.equal(await CampaignOperationEntry.countDocuments({ companyId, campaignId }), 2);
    assert.equal(await InventoryLot.countDocuments({ companyId, itemId: strip }), 2);

    const candidates = await listProductionOrders(companyId, { status: 'DRAFT', outputFamilyCode: 'MODULE' });
    assert.deepEqual(candidates.map(order => String(order._id)), [String(orderId)]);
    await assert.rejects(releaseProductionOrder(companyId, orderId, operatorId), error => /^INSUFFICIENT_/.test(error.code));
    assert.equal((await ProductionOrder.findById(orderId).lean()).status, 'DRAFT');
    assert.equal((await InventoryLot.findById(wipLot._id).lean()).onHandQuantity, 4);
    assert.equal(await InventoryTransaction.countDocuments({ companyId, idempotencyKey: `mo-release:${orderId}` }), 0);

    await postReceipt(companyId, operatorId, {
      itemId: strip, warehouseId, quantity: 2, catchQuantity: 14, unitCost: 1, idempotencyKey: 'extra-strip-stock',
    });
    const released = await releaseProductionOrder(companyId, orderId, operatorId);
    const retried = await releaseProductionOrder(companyId, orderId, operatorId);
    assert.equal(released.status, 'RELEASED');
    assert.equal(released.materials[0].issuedQuantity, 10);
    assert.equal(String(retried.materialIssueTransactionId), String(released.materialIssueTransactionId));
    assert.equal(released.directStripLots[0].outputInventoryLotId.onHandQuantity, 0);
    assert.equal(await InventoryTransaction.countDocuments({ companyId, idempotencyKey: `mo-release:${orderId}` }), 1);
    const materialIssue = await InventoryTransaction.findById(released.materialIssueTransactionId).lean();
    assert.deepEqual(materialIssue.entries.map(row => [row.qualityStatus, row.quantity, row.catchQuantity]), [
      ['HOLD', 4, 24], ['AVAILABLE', 6, 38],
    ]);
    assert.equal(String(materialIssue.entries[0].lotId), String(wipLot._id));
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
