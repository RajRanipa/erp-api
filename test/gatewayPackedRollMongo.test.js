import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import Campaign from '../models/Campaign.js';
import Company from '../models/Company.js';
import InventoryLot from '../models/InventoryLot.js';
import InventorySerial from '../models/InventorySerial.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemClass from '../models/ItemClass.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import Warehouse from '../models/Warehouse.js';
import { gatewayIdentityForRecord } from '../services/gatewayInventoryService.js';
import { ingestBlanketBatch } from '../services/gatewayProductionService.js';
import { postReceipt } from '../services/inventoryService.js';

const id = () => new mongoose.Types.ObjectId();

test('gateway commits packing and serial before returning one recoverable Code 128 job', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
  timeout: 20000,
}, async () => {
  // Use the fixed test-only loopback replica set; never use ERP credentials.
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_gateway_test_${id()}?replicaSet=orient_dispatch_test`, {
    serverSelectionTimeoutMS: 5000,
    monitorCommands: true,
  });
  try {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const companyId = id();
    await Company.collection.insertOne({ _id: companyId, companyName: 'Test factory' });
    const warehouse = await Warehouse.create({ companyId, code: 'TEST', name: 'Test warehouse' });
    const at = '2026-12-10T06:00:00.000Z';
    const campaign = await Campaign.create({ companyId, name: 'Test line', status: 'RUNNING', startDate: at });
    const itemClassId = (await ItemClass.collection.insertOne({ companyId, code: 'PACKAGING' })).insertedId;
    const family = async code => (await ItemFamily.collection.insertOne({
      companyId, code, itemClassId, status: 'active',
    })).insertedId;
    const common = { companyId, itemClassId, status: 'active' };
    const bag = (await ItemMaster.collection.insertOne({
      ...common, sku: 'BAG', name: 'Plastic Bag', familyId: await family('PLASTIC_BAG'),
      baseUom: 'nos', catchMode: 'NONE', capabilities: { inventory: true, consumable: true },
    })).insertedId;
    const dimensions = { productCode: 1, temperatureValue: 1260, densityValue: 128, sizeCode: 1 };
    const roll = (await ItemMaster.collection.insertOne({
      ...common, sku: 'ROLL', name: 'Test Blanket', familyId: await family('BLANKET'),
      baseUom: 'roll', catchUom: 'kg', catchMode: 'MEASURED',
      capabilities: { inventory: true, manufacturable: true }, trackingPolicy: { serialTracked: true },
      attributes: gatewayIdentityForRecord(dimensions).attributes,
    })).insertedId;
    await postReceipt(companyId, null, {
      itemId: bag, warehouseId: warehouse._id, quantity: 3, unitCost: 2,
      lotNo: 'BAG-FIFO', idempotencyKey: 'fixture-bag-stock',
    });

    let serialReads = 0;
    const observe = event => {
      if (event.commandName === 'find' && event.command.find === 'inventoryserials') serialReads++;
    };
    const client = mongoose.connection.getClient();
    client.on('commandStarted', observe);
    const send = (recordId, status = 1) => ingestBlanketBatch({
      companyId,
      payload: {
        gatewayId: 'test-pi', labelFormat: 'CODE_128', clientBatchId: recordId,
        records: [{ recordId, scaleNo: status ? 1 : 2, productCode: 1,
          temperature: 1260, density: 128, sizeCode: 1, weight: 12.345, status, at }],
      },
    }).then(response => response.recordResults[0]);
    const first = await send('first-roll');
    assert.equal(first.printStatus, 'READY', first.message);
    assert.equal(serialReads, 1, 'fresh label reuses the serial fetched after commit');
    const duplicate = await send('first-roll');
    assert.equal(duplicate.storageStatus, 'DUPLICATE');
    assert.deepEqual(duplicate.printJob, first.printJob);
    const second = await send('second-roll');
    assert.equal(second.printStatus, 'READY', second.message);
    assert.equal(first.printJob.barcode.format, 'CODE_128');
    assert.equal(first.printJob.barcode.value, first.printJob.data.serialNo);
    assert.notEqual(first.printJob.barcode.value, second.printJob.barcode.value);
    assert.equal(first.printJob.data.weight.value, 12.345);
    assert.equal(first.printJob.qr, undefined);
    const rejected = await send('rejected-roll', 0);
    assert.equal(rejected.printStatus, 'NOT_APPLICABLE');
    assert.equal(rejected.printJob, null);
    client.off('commandStarted', observe);

    const lot = await InventoryLot.findOne({ companyId, itemId: roll, processStatus: 'PACKED' }).lean();
    assert.equal(lot.originalQuantity, 2);
    assert.equal(lot.onHandCatchQuantity, 24.69);
    assert.equal(lot.packingLabel, 'Plastic Bag');
    assert.deepEqual(lot.packagingComponents, [{ itemId: bag, quantity: 1, uom: 'nos' }]);
    assert.equal((await InventoryLot.findOne({ itemId: bag, companyId }).lean()).onHandQuantity, 1);
    assert.equal(await InventoryTransaction.countDocuments({ companyId, type: 'CONVERSION' }), 2);
    assert.equal(await InventorySerial.countDocuments({ companyId, qualityStatus: 'ACCEPTED' }), 2);
    assert.equal((await Campaign.findById(campaign._id).lean()).totalBlanketRollsProduced, 3);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
