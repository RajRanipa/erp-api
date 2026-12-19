import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import InventoryAlertCheck from '../models/InventoryAlertCheck.js';
import InventoryLot from '../models/InventoryLot.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemMaster from '../models/ItemMaster.js';
import OperationsAlert from '../models/OperationsAlert.js';
import Warehouse from '../models/Warehouse.js';
import { postReceipt } from '../services/inventoryService.js';
import { processOneInventoryAlertCheck } from '../services/inventoryAlertWorker.js';

test('stock commits with a durable, retryable check and each channel is queued once', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
  timeout: 20000,
}, async t => {
  const companyId = new mongoose.Types.ObjectId();
  const uri = `mongodb://127.0.0.1:28149/orient_check_${companyId}?replicaSet=orient_dispatch_test`;
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const warehouse = await Warehouse.create({ companyId, name: 'Main', code: 'MAIN' });
    const { insertedId: itemId } = await ItemMaster.collection.insertOne({
      companyId, status: 'active', name: 'Plastic bag', sku: 'PB', baseUom: 'nos',
      minimumStock: 100, capabilities: { inventory: true }, catchMode: 'NONE',
    });
    const receipt = () => postReceipt(companyId, null, {
      itemId, warehouseId: warehouse._id, lotNo: 'TEST', quantity: 3, unitCost: 4,
      idempotencyKey: 'one-receipt',
    });

    // An outbox insert failure must not leave a posted transaction without a job.
    const fail = t.mock.method(InventoryAlertCheck, 'insertMany', async () => {
      throw new Error('fixture outbox unavailable');
    });
    await assert.rejects(receipt, /outbox unavailable/);
    fail.mock.restore();
    assert.equal(await InventoryTransaction.countDocuments(), 0);
    assert.equal(await InventoryLot.countDocuments(), 0);
    assert.equal(await InventoryAlertCheck.countDocuments(), 0);

    const { transaction } = await receipt();
    assert.equal((await receipt()).duplicate, true);
    assert.equal(await InventoryAlertCheck.countDocuments(), 1);
    assert.equal(await OperationsAlert.countDocuments(), 0, 'no threshold check on request path');
    const filter = { _id: transaction._id, companyId };
    const original = await InventoryAlertCheck.findOne(filter).lean();
    assert.equal(original.attempts, 0);
    const priorHour = new Date(Date.now() - 3600_000);
    await InventoryAlertCheck.updateOne(filter, { $set: { queuedAt: priorHour } });

    // Restart, then fail between the first and second channel upserts.
    await mongoose.disconnect();
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
    const write = OperationsAlert.bulkWrite.bind(OperationsAlert);
    const lostReply = t.mock.method(OperationsAlert, 'bulkWrite', async (ops, options) => {
      await write(ops.slice(0, 1), options);
      throw new Error('fixture lost acknowledgement');
    });
    const claimed = await Promise.all([processOneInventoryAlertCheck(), processOneInventoryAlertCheck()]);
    lostReply.mock.restore();
    assert.deepEqual(claimed.sort(), [false, true]);
    const retry = await InventoryAlertCheck.findOne(filter).lean();
    assert.equal(retry.attempts, 1);
    assert.ok(retry.nextAttemptAt > new Date());
    assert.equal(await processOneInventoryAlertCheck(), false);
    assert.equal(await OperationsAlert.countDocuments(), 0, 'the partial channel write was rolled back');
    await InventoryAlertCheck.updateOne(filter, { $set: { nextAttemptAt: new Date(0) } });
    assert.equal(await processOneInventoryAlertCheck(), true);
    const jobs = await OperationsAlert.find({ companyId }).lean();
    assert.deepEqual(jobs.map(event => event.channel).sort(), ['email', 'push']);
    for (const event of jobs) {
      assert.ok(event._id.includes(`low-stock:${itemId}:${Math.floor(+priorHour / 3600_000)}:`));
      assert.match(event.body, /Available stock: 3 nos/);
      assert.match(event.body, /Warehouse: Main/);
    }
    assert.equal(await processOneInventoryAlertCheck(), false);
    assert.equal(await InventoryAlertCheck.countDocuments(), 0);
    assert.equal(await OperationsAlert.countDocuments(), 2);
    assert.equal(await InventoryTransaction.countDocuments(), 1);
    assert.equal((await InventoryLot.findOne({ itemId })).onHandQuantity, 3);
  } finally {
    if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
