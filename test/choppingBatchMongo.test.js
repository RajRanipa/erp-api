import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import ChoppingBatch from '../models/ChoppingBatch.js';
import InventoryLot from '../models/InventoryLot.js';
import InventorySerial from '../models/InventorySerial.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import Warehouse from '../models/Warehouse.js';
import { listChoppingBatches, processChopping } from '../services/manufacturingService.js';
import { listStock, postReceipt } from '../services/inventoryService.js';

const id = () => new mongoose.Types.ObjectId();
const insert = async (model, data) => (await model.collection.insertOne(data)).insertedId;

test('chopping records a weighed partial batch before stock reconciliation', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
}, async () => {
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_chopping_${id()}?replicaSet=orient_dispatch_test`);
  try {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const companyId = id(), actor = id();
    const post = input => processChopping(companyId, actor, input);
    const floor = { sourceType: 'NC_ROLL', grade: '1260', outputQuantity: 12.5, idempotencyKey: 'floor-1' };
    const recorded = await Promise.all([post(floor), post(floor)]);
    assert.deepEqual(recorded.map(row => row.duplicate).sort(), [false, true]);
    const { batchNo } = recorded[0].batch;
    assert.equal(await InventoryTransaction.countDocuments(), 0);
    assert.equal(await ChoppingBatch.countDocuments(), 1);
    await assert.rejects(post({ ...floor, outputQuantity: 12 }), { code: 'CHOPPING_KEY_CONFLICT' });
    await assert.rejects(post({ ...floor, sourceType: 'BULK' }), { code: 'INVALID_CHOPPING_SOURCE' });
    await assert.rejects(post({ ...floor, outputQuantity: 0 }), { code: 'INVALID_QUANTITY' });
    assert.equal((await listChoppingBatches(id())).batches.length, 0);

    const itemClassId = id();
    const warehouseId = await insert(Warehouse, { companyId, status: 'active', name: 'Floor', code: 'TEST' });
    const makeItem = async (code, baseUom, extra = {}) => {
      const familyId = await insert(ItemFamily, { companyId, code, status: 'active' });
      const attributes = [{ code: 'classification_temperature', normalizedValue: '1260' }];
      if (code === 'CHOPPED_FIBRE') attributes.push({ code: 'chopping_grade', normalizedValue: 'normal' });
      return insert(ItemMaster, { companyId, itemClassId, familyId, sku: code, name: code, status: 'active', attributes,
        baseUom, catchMode: 'NONE', capabilities: { inventory: true }, ...extra });
    };
    const ncId = await makeItem('BLANKET', 'roll', { catchUom: 'kg', catchMode: 'MEASURED', trackingPolicy: { serialTracked: true } });
    const outputItemId = await makeItem('CHOPPED_FIBRE', 'kg');
    const etId = await makeItem('ET', 'kg');
    const nc = { itemId: ncId, warehouseId, lotNo: 'NC-LOT', processStatus: 'REJECTED', qualityStatus: 'REJECTED' };
    const { transaction } = await postReceipt(companyId, actor, { ...nc, sourceType: 'CAMPAIGN_OUTPUT',
      quantity: 4, catchQuantity: 28, unitCost: 2, idempotencyKey: 'nc-receipt' });
    const lotId = transaction.entries[0].lotId;
    // One historical roll has an exact weight, one only its label; the others were recorded together.
    const oldSerial = { companyId, warehouseId, lotId, itemId: ncId, qualityStatus: 'REJECTED',
      state: 'AVAILABLE', catchUom: 'kg', baseQuantity: 1 };
    await insert(InventorySerial, { ...oldSerial, serialNo: 'legacy-1', createdAt: new Date(0), catchQuantity: 10 });
    await insert(InventorySerial, { ...oldSerial, serialNo: 'legacy-2', createdAt: new Date(1), catchQuantity: null });
    const et = { itemId: etId, warehouseId, lotNo: 'ET-LOT', processStatus: 'AVAILABLE', qualityStatus: 'AVAILABLE' };
    await postReceipt(companyId, actor, { ...et, sourceType: 'CAMPAIGN_OUTPUT', quantity: 10, unitCost: 2, idempotencyKey: 'et-receipt' });
    const inputs = [{ ...nc, quantity: 3 }];
    const detail = { batchNo, reconcileBatchId: recorded[0].batch._id, outputItemId, outputWarehouseId: warehouseId,
      outputQuantity: 12.5, inputs };
    await assert.rejects(post({ ...detail, inputs: [{ ...et, quantity: 3 }] }), { code: 'CHOPPING_RECONCILIATION_MISMATCH' });
    await assert.rejects(post({ ...detail, inputs: [{ ...nc, quantity: 9 }] }), { code: 'INSUFFICIENT_COST_BALANCE' });
    assert.equal((await listChoppingBatches(companyId)).batches[0].status, 'PENDING_INPUT_RECONCILIATION');
    assert.equal(await InventoryLot.countDocuments({ itemId: outputItemId }), 0);
    const posted = await Promise.all([post(detail), post(detail)]);
    assert.deepEqual(posted.map(row => row.duplicate).sort(), [false, true]);
    assert.equal(String(posted[0].transaction._id), String(posted[1].transaction._id));
    assert.equal(posted[0].transaction.entries[0].catchQuantity, 22);
    assert.equal(posted[0].transaction.entries[0].serialIds.length, 1);
    assert.equal((await InventorySerial.findOne({ serialNo: 'legacy-1' })).state, 'CONSUMED');
    assert.equal((await InventoryLot.findById(lotId)).onHandCatchQuantity, 6);
    await assert.rejects(post({ ...detail, inputs: [{ ...nc, quantity: 2 }] }), { code: 'CHOPPING_RECONCILIATION_CONFLICT' });

    const etBatch = await post({ ...floor, sourceType: 'ET', outputQuantity: 1.5, idempotencyKey: 'floor-2' });
    await post({ ...detail, reconcileBatchId: etBatch.batch._id, batchNo: etBatch.batch.batchNo, outputQuantity: 1.5,
      inputs: [{ ...et, quantity: 2 }] });
    assert.equal((await InventoryLot.findOne({ itemId: etId })).onHandQuantity, 8);
    assert.equal((await listChoppingBatches(companyId)).batches.length, 0);
    const page = await listChoppingBatches(companyId, { status: 'POSTED', limit: 1 });
    assert.ok(page.nextCursor);
    assert.equal((await listChoppingBatches(companyId, { status: 'POSTED', cursor: page.nextCursor })).batches[0].batchNo, batchNo);
    assert.equal((await listStock(companyId, { familyCode: 'ET', temperature: '1260' })).length, 1);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
