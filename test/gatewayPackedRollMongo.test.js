import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import Campaign from '../models/Campaign.js';
import Company from '../models/Company.js';
import GatewayIngestBatch from '../models/GatewayIngestBatch.js';
import InventoryAlertCheck from '../models/InventoryAlertCheck.js';
import InventoryLot from '../models/InventoryLot.js';
import InventorySerial from '../models/InventorySerial.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemClass from '../models/ItemClass.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemPackingOption from '../models/ItemPackingOption.js';
import { gatewayPackingOptions } from '../controllers/gatewayProductionController.js';
import { savePackingOption } from '../services/itemPackingOptionService.js';
import { activateRecipe, createRecipe } from '../services/manufacturingService.js';
import ItemMaster from '../models/ItemMaster.js';
import ManufacturingRecipe from '../models/ManufacturingRecipe.js';
import OperationsAlert from '../models/OperationsAlert.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import Warehouse from '../models/Warehouse.js';
import {
  buildGatewayInventoryReceiptInput, gatewayIdentityForRecord, postAndLinkGatewayInventory,
} from '../services/gatewayInventoryService.js';
import { ingestBlanketBatch, reconcilePendingGatewayInventory } from '../services/gatewayProductionService.js';
import {
  queuePendingGatewayAlerts, queuePendingGatewayBomAlerts, queuePendingGatewayPackingChoiceAlerts,
} from '../services/operationsAlertService.js';
import { processGatewayPackingGroup } from '../services/gatewayPackingWorker.js';
import { postGatewayPackedBlanketReceipt, postManualProductionReceipt, postReceipt } from '../services/inventoryService.js';

const id = () => new mongoose.Types.ObjectId();

test('gateway commits packing and serial before returning one recoverable Code 128 job', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
  timeout: 60000,
}, async t => {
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
    const finishedClass = (await ItemClass.collection.insertOne({ companyId, code: 'FINISHED_GOOD' })).insertedId;
    const family = async (code, classId = itemClassId) => (await ItemFamily.collection.insertOne({
      companyId, code, itemClassId: classId, status: 'active',
    })).insertedId;
    const common = { companyId, itemClassId, status: 'active' };
    const bag = (await ItemMaster.collection.insertOne({
      ...common, sku: 'BAG', name: 'Plastic Bag', familyId: await family('PLASTIC_BAG'),
      baseUom: 'nos', catchMode: 'NONE', capabilities: { inventory: true, consumable: true },
    })).insertedId;
    const dimensions = { productCode: 1, temperatureValue: 1260, densityValue: 128, sizeCode: 1 };
    const roll = (await ItemMaster.collection.insertOne({
      ...common, sku: 'ROLL', name: 'Test Blanket', itemClassId: finishedClass, familyId: await family('BLANKET', finishedClass),
      baseUom: 'roll', catchUom: 'kg', catchMode: 'MEASURED',
      capabilities: { inventory: true, manufacturable: true }, trackingPolicy: { serialTracked: true },
      attributes: gatewayIdentityForRecord(dimensions).attributes,
    })).insertedId;
    await postReceipt(companyId, null, {
      itemId: bag, warehouseId: warehouse._id, quantity: 3, unitCost: 2,
      lotNo: 'BAG-FIFO', idempotencyKey: 'fixture-bag-stock',
    });

    let serialReads = 0;
    let bagCostReads = 0;
    let packingLookups = 0;
    let packingReloads = 0;
    const observe = event => {
      if (event.commandName === 'find' && event.command.find === 'inventoryserials') serialReads++;
      if (event.command.find === 'inventorycostbalances'
        && String(event.command.filter?.itemId) === String(bag)) bagCostReads++;
      if (event.command.autocommit === false) {
        if (event.command.aggregate === 'itemmasters'
          && String(event.command.pipeline[0].$match?._id) === String(roll)) packingLookups++;
        if (['itemmasters', 'itemfamilies', 'itemclasses', 'manufacturingrecipes', 'warehouses', 'companies', 'campaigns']
          .includes(event.command.find)) packingReloads++;
      }
    };
    const client = mongoose.connection.getClient();
    const directSize = { dimensions: { length: 7300, width: 610, thickness: 25 } };
    const record = (recordId, status = 1, batchNo = '', size = { sizeCode: 1 }) => ({
      recordId, scaleNo: status ? 1 : 2, productCode: 1, temperature: 1260,
      density: 128, ...size, weight: 12.345, status, at, batchNo,
    });
    const sendBatch = (clientBatchId, records) => ingestBlanketBatch({
      companyId,
      payload: { gatewayId: 'test-pi', labelFormat: 'CODE_128', contractVersion: '2.0', clientBatchId, records },
    }).then(response => response.recordResults);
    const send = async (recordId, status = 1, batchNo = '', size) =>
      (await sendBatch(recordId, [record(recordId, status, batchNo, size)]))[0];
    const assertHeld = async (recordId, result) => {
      assert.equal(result.inventoryStatus, 'PENDING_MAPPING', result.message);
      assert.equal(result.printStatus, 'PENDING');
      assert.equal(result.printJob, null);
      assert.equal(result.awaitingRecoveredLabel, true);
      const capture = await ProductionBlanketRoll.findOne({ companyId, recordId }).lean();
      assert.equal(capture.inventoryPosted, false);
      assert.equal(capture.inventoryRecovery.failureCode, 'FINISHED_GOOD_BOM_REQUIRED');
      assert.ok(capture.inventoryRecovery.nextAttemptAt instanceof Date);
      assert.equal(String(capture.itemId), String(roll));
      assert.equal(capture.bomAlertPending, true);
      assert.ok(!capture.packingChoiceAlertPending);
      assert.ok(!capture.inventoryTransactionId && !capture.inventorySerialId);
      assert.equal(await InventoryTransaction.countDocuments({ companyId, referenceId: String(capture._id) }), 0);
      assert.equal(await InventorySerial.countDocuments({ companyId, sourceId: String(capture._id) }), 0);
      return capture;
    };

    const missing = await assertHeld('no-bom', await send('no-bom', 1, 'NO-BOM'));
    const heldDuplicate = await send('no-bom', 1, 'NO-BOM');
    assert.equal(heldDuplicate.storageStatus, 'DUPLICATE');
    assert.equal(heldDuplicate.printJob, null);
    const originalBag = await ItemMaster.findById(bag).lean();
    const otherBag = (await ItemMaster.collection.insertOne({
      ...originalBag, _id: id(), sku: 'BAG-OTHER', attributeFingerprint: 'bag-other',
    })).insertedId;
    const recipeId = await createRecipe(companyId, null, {
      outputItemId: roll, basisQuantity: 2,
      components: [
        { itemId: bag, quantity: 1, stage: 'PACKING' },
        { itemId: bag, quantity: 1, stage: 'PACKING' },
        { itemId: bag, quantity: 3, stage: 'RELEASE' },
      ],
    });
    await assertHeld('draft-bom', await send('draft-bom', 1, 'DRAFT-BOM'));
    assert.equal(await InventoryLot.countDocuments({ companyId, itemId: roll }), 0);
    assert.equal(await InventorySerial.countDocuments({ companyId, itemId: roll }), 0);
    assert.equal((await InventoryLot.findOne({ itemId: bag, companyId }).lean()).onHandQuantity, 3);
    await queuePendingGatewayBomAlerts();
    assert.equal(await OperationsAlert.countDocuments({ companyId, source: 'bom', channel: 'push' }), 1);
    await assert.rejects(postManualProductionReceipt(companyId, null, {
      receiptMode: 'GATEWAY_FALLBACK', itemId: roll, campaignId: campaign._id, warehouseId: warehouse._id,
      manufacturedAt: at, manualReason: 'Missed roll', quantity: 1, idempotencyKey: 'manual-with-draft',
      units: [{ catchQuantity: 12 }],
    }), { code: 'FINISHED_GOOD_BOM_REQUIRED' });
    await activateRecipe(companyId, recipeId, null);

    client.on('commandStarted', observe);
    const first = await send('first-roll');
    assert.equal(first.inventoryStatus, 'POSTED', first.message);
    assert.equal((await ProductionBlanketRoll.findOne({ companyId, recordId: 'first-roll' })).bomAlertPending, undefined);
    assert.equal(first.printStatus, 'READY', first.message);
    assert.equal(serialReads, 0, 'fresh label reuses the serial inserted in the committed transaction');
    assert.equal(bagCostReads, 1, 'the existing accounting row is reused for the write');
    assert.equal(packingLookups, 1, 'one transactional query resolves the bag from the active BOM');
    assert.equal(packingReloads, 0, 'validated packing and warehouse details are reused');
    const duplicate = await send('first-roll');
    assert.equal(serialReads, 1, 'a replay reloads the committed serial');
    assert.equal(duplicate.storageStatus, 'DUPLICATE');
    assert.deepEqual(duplicate.printJob, first.printJob);

    const [second, rejected, conflicting, emptyNC, emptyOK] = await sendBatch('mixed-sizes', [
      record('second-roll', 1, '', directSize),
      record('rejected-roll', 0),
      record('conflicting-size', 1, '', { ...directSize, sizeCode: 9 }),
      { ...record('empty-nc', 0), weight: Math.fround(0.05) },
      { ...record('empty-ok'), weight: 0.05, packingTypeCode: 5, unitsPerPack: 1 },
    ]);
    assert.equal(second.inventoryStatus, 'POSTED', second.message);
    assert.equal(second.printStatus, 'READY', second.message);
    assert.deepEqual(second.printJob.data.specifications, first.printJob.data.specifications);
    const captured = await ProductionBlanketRoll.findOne({ companyId, recordId: 'second-roll' }).lean();
    assert.deepEqual(captured.dimensions, directSize.dimensions);
    assert.equal(captured.sizeCode, undefined);
    assert.equal(captured.bomAlertPending, undefined);
    assert.equal(conflicting.accepted, false);
    assert.equal(conflicting.retryable, false);
    assert.equal(conflicting.code, 'INVALID_GATEWAY_DIMENSIONS');
    for (const empty of [emptyNC, emptyOK]) {
      assert.equal(empty.accepted, false);
      assert.equal(empty.retryable, false);
      assert.equal(empty.code, 'GATEWAY_EMPTY_BLANKET_WEIGHT');
      assert.equal(empty.printStatus, 'NOT_APPLICABLE');
      assert.equal(empty.printJob, null);
    }
    assert.equal(await ProductionBlanketRoll.countDocuments({ companyId, recordId: { $in: ['empty-nc', 'empty-ok'] } }), 0);
    const auditedBatch = await GatewayIngestBatch.findOne({ companyId, clientBatchId: 'mixed-sizes' }).lean();
    assert.equal(auditedBatch.rawPayload.records.at(-2).weight, Math.fround(0.05));
    assert.equal(auditedBatch.processingSummary.recordResults.at(-2).retryable, false);
    assert.equal(first.printJob.barcode.format, 'CODE_128');
    assert.equal(first.printJob.barcode.value, first.printJob.data.serialNo);
    assert.notEqual(first.printJob.barcode.value, second.printJob.barcode.value);
    assert.equal(first.printJob.data.weight.value, 12.345);
    assert.equal(first.printJob.data.manufacturerName, 'Test factory');
    assert.equal(first.printJob.data.productName, 'Test Blanket');
    assert.equal(first.printJob.qr, undefined);
    assert.equal(rejected.inventoryStatus, 'POSTED', rejected.message);
    assert.equal(rejected.printStatus, 'NOT_APPLICABLE');
    assert.equal(rejected.printJob, null);
    client.off('commandStarted', observe);
    const ncReplay = await send('rejected-roll', 0);
    assert.equal(ncReplay.storageStatus, 'DUPLICATE');
    const ncCapture = await ProductionBlanketRoll.findOne({ companyId, recordId: 'rejected-roll' }).lean();
    assert.equal(ncCapture.inventorySerialNo, null);
    assert.equal(ncCapture.inventorySerialId, null);
    assert.equal(await InventorySerial.countDocuments({ companyId, qualityStatus: 'REJECTED' }), 0);
    const ncLot = await InventoryLot.findOne({ companyId, itemId: roll, processStatus: 'REJECTED' }).lean();
    assert.deepEqual([ncLot.originalQuantity, ncLot.originalCatchQuantity, ncLot.onHandQuantity, ncLot.onHandCatchQuantity],
      [1, 12.345, 1, 12.345]);

    const lot = await InventoryLot.findOne({ companyId, itemId: roll, processStatus: 'PACKED' }).lean();
    assert.equal(lot.originalQuantity, 2);
    assert.equal(lot.onHandCatchQuantity, 24.69);
    assert.equal(lot.packingLabel, 'Plastic Bag');
    assert.deepEqual(lot.packagingComponents, [{ itemId: bag, quantity: 1, uom: 'nos' }]);
    assert.equal((await InventoryLot.findOne({ itemId: bag, companyId }).lean()).onHandQuantity, 1);
    assert.equal(await InventoryTransaction.countDocuments({ companyId, type: 'CONVERSION' }), 2);
    assert.equal(await InventorySerial.countDocuments({ companyId, qualityStatus: 'ACCEPTED' }), 2);
    assert.equal((await Campaign.findById(campaign._id).lean()).totalBlanketRollsProduced, 5);

    const manualNc = await postManualProductionReceipt(companyId, null, {
      receiptMode: 'GATEWAY_FALLBACK', itemId: roll, campaignId: campaign._id, warehouseId: warehouse._id,
      manufacturedAt: at, manualReason: 'NC output', qualityStatus: 'REJECTED', quantity: 2,
      catchQuantity: 24.5, idempotencyKey: 'manual-nc', lotNo: 'MANUAL-NC',
    });
    assert.deepEqual(manualNc.serials, []);
    assert.equal(manualNc.transaction.type, 'RECEIPT');
    const [ncEntry] = manualNc.transaction.entries;
    assert.deepEqual([ncEntry.qualityStatus, ncEntry.processStatus, ncEntry.quantity, ncEntry.catchQuantity],
      ['REJECTED', 'REJECTED', 2, 24.5]);

    // One remaining bag at 2 plus ten at 21.80 establishes an exact average of 20.
    await postReceipt(companyId, null, { itemId: bag, warehouseId: warehouse._id,
      quantity: 10, unitCost: 21.8, lotNo: 'BAG-NEW-PRICE', idempotencyKey: 'fixture-new-bag-price' });
    const blocked = await send('lot-conflict');
    assert.equal(blocked.inventoryStatus, 'FAILED');
    assert.match(blocked.message, /unit cost/);
    assert.equal(blocked.printJob, null);
    assert.equal(blocked.awaitingRecoveredLabel, undefined);
    const reviewed = await ProductionBlanketRoll.findOne({ companyId, recordId: 'lot-conflict' }).lean();
    assert.equal(reviewed.inventoryRecovery.reviewRequired, true);
    assert.equal(reviewed.inventoryRecovery.attempts, 1);
    assert.equal(await InventoryTransaction.countDocuments({ companyId, type: 'CONVERSION' }), 2);
    assert.equal((await InventoryLot.aggregate([
      { $match: { itemId: bag, companyId } },
      { $group: { _id: null, quantity: { $sum: '$onHandQuantity' } } },
    ]))[0].quantity, 11, 'failed posting rolls back the bag issue');
    assert.equal((await reconcilePendingGatewayInventory({ companyId })).claimed, 0);
    await send('lot-conflict');
    assert.equal((await ProductionBlanketRoll.findById(reviewed._id).lean()).inventoryRecovery.attempts, 1);

    const unmappedSize = { dimensions: { length: 7300, width: 610, thickness: 12 } };
    const unmappedResults = await sendBatch('unmapped-qualities', [
      record('unmapped-accepted', 1, '', unmappedSize),
      record('unmapped-rejected', 0, '', unmappedSize),
    ]);
    for (const result of unmappedResults) {
      assert.equal(result.inventoryStatus, 'PENDING_MAPPING');
      assert.equal(result.printJob, null);
      const held = await ProductionBlanketRoll.findOne({ companyId, recordId: result.recordId }).lean();
      assert.equal(held.inventoryLastError, 'No active BLANKET Item Master record matches the PLC attributes');
      assert.equal(held.inventoryPosted, false);
      assert.equal(held.inventoryRecovery.reviewRequired, true);
      assert.ok(held.inventoryRecovery.alertPendingAt instanceof Date);
    }
    assert.equal(await queuePendingGatewayAlerts(), 3);
    assert.equal(await queuePendingGatewayAlerts(), 0);
    assert.deepEqual((await OperationsAlert.distinct('channel', { companyId, source: 'gateway' })).sort(), ['email', 'push']);

    const mock = t.mock.method(ItemMaster, 'aggregate', () => { throw new Error('fixture: temporary database failure'); });
    const transient = await send('temporary-failure', 1, 'TRANSIENT', directSize);
    mock.mock.restore();
    assert.equal(transient.awaitingRecoveredLabel, true);
    assert.equal(transient.printJob, null);
    assert.equal((await reconcilePendingGatewayInventory({ companyId })).claimed, 0);
    await ProductionBlanketRoll.updateOne({ companyId, recordId: 'temporary-failure' }, {
      $set: { 'inventoryRecovery.nextAttemptAt': new Date(0) },
    });
    const cycles = await Promise.all([reconcilePendingGatewayInventory({ companyId }), reconcilePendingGatewayInventory({ companyId })]);
    assert.equal(cycles.reduce((total, cycle) => total + cycle.posted, 0), 1);
    const recovered = await send('temporary-failure', 1, 'TRANSIENT', directSize);
    assert.equal(recovered.printStatus, 'READY', recovered.message);
    assert.equal(recovered.printJob.barcode.format, 'CODE_128');
    assert.equal(await InventoryTransaction.countDocuments({ companyId, type: 'CONVERSION' }), 3);
    assert.equal(await InventorySerial.countDocuments({ companyId, qualityStatus: 'ACCEPTED' }), 3);

    await ItemMaster.updateOne({ _id: bag }, { status: 'archived' });
    const missingBag = await send('missing-bag');
    assert.equal(missingBag.inventoryStatus, 'FAILED');
    assert.match(missingBag.message, /Plastic Bag components must be active/i);
    assert.equal(missingBag.printJob, null);
    await ItemMaster.updateOne({ _id: bag }, { status: 'active' });
    await ManufacturingRecipe.updateOne({ _id: recipeId }, { $set: { 'components.$[].itemId': otherBag } });
    const outOfBags = await send('no-bag-stock', 1, 'EMPTY-STOCK');
    assert.equal(outOfBags.inventoryStatus, 'FAILED');
    assert.match(outOfBags.message, /insufficient/i);
    assert.equal(outOfBags.printJob, null);
    await ManufacturingRecipe.updateOne({ _id: recipeId }, { $set: { 'components.$[].itemId': bag } });
    assert.equal(await InventoryTransaction.countDocuments({ companyId, type: 'CONVERSION' }), 3);

    await ProductionBlanketRoll.updateOne({ _id: missing._id }, {
      $set: { 'inventoryRecovery.nextAttemptAt': new Date(0) },
    });
    const cycle = await reconcilePendingGatewayInventory({ companyId });
    assert.equal(cycle.posted, 1);
    const replayAfterActivation = await send('no-bom', 1, 'NO-BOM');
    assert.equal(replayAfterActivation.printStatus, 'READY');
    assert.equal(replayAfterActivation.printJob.data.weight.value, missing.weightKg);
    assert.equal(replayAfterActivation.storageStatus, 'DUPLICATE');
    assert.deepEqual((await send('no-bom', 1, 'NO-BOM')).printJob, replayAfterActivation.printJob);
    const recoveredReceipts = await InventoryTransaction.find({ companyId, referenceId: String(missing._id) }).lean();
    assert.equal(recoveredReceipts.length, 1);
    assert.equal(String(recoveredReceipts[0].recipeId), String(recipeId));
    assert.deepEqual(recoveredReceipts[0].entries.map(entry => [entry.direction, String(entry.itemId), entry.quantity]),
      [['OUT', String(bag), 1], ['IN', String(roll), 1]]);
    packingLookups = 0;
    packingReloads = 0;
    client.on('commandStarted', observe);
    const packedWithBom = await send('bag-from-bom', 1, 'BOM-PACK');
    client.off('commandStarted', observe);
    assert.equal(packedWithBom.printStatus, 'READY', packedWithBom.message);
    assert.equal(packingLookups, 1, 'one transactional query includes the active packing BOM');
    assert.equal(packingReloads, 0);
    const bomLot = await InventoryLot.findOne({ companyId, itemId: roll, lotNo: 'BOM-PACK-OK-PB' });
    assert.equal(bomLot.packingKey, lot.packingKey);
    const packingTransaction = await InventoryTransaction.findOne({ companyId, type: 'CONVERSION',
      'entries.lotId': bomLot._id,
    }).lean();
    const bagIssue = packingTransaction.entries.find(entry => entry.direction === 'OUT');
    assert.equal(String(packingTransaction.recipeId), String(recipeId));
    assert.equal((await ProductionBlanketRoll.findOne({ companyId, recordId: 'bag-from-bom' })).bomAlertPending, undefined);
    assert.equal(String(bagIssue.itemId), String(bag));
    assert.equal(bagIssue.quantity, 1);

    const pack = overrides => postGatewayPackedBlanketReceipt(String(companyId), null, {
      itemId: String(roll), warehouseId: String(warehouse._id), quantity: 1, catchQuantity: 12,
      units: [{ catchQuantity: 12, catchSource: 'PLC_PI' }],
      campaignId: campaign._id, manufacturedAt: at, idempotencyKey: String(id()), ...overrides,
    });
    // A retry after posting but before linking the gateway row must reuse
    // the committed stock transaction, serial and alert check.
    const checksBeforeReplay = await InventoryAlertCheck.countDocuments({ companyId });
    assert.ok(await InventoryAlertCheck.exists({ _id: packingTransaction._id, companyId }));
    const replay = await pack({ idempotencyKey: packingTransaction.idempotencyKey });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.serials[0].serialNo, packedWithBom.printJob.data.serialNo);
    assert.equal(replay.serials[0].traceSnapshot.campaignName, 'Test line');
    assert.equal(await InventoryAlertCheck.countDocuments({ companyId }), checksBeforeReplay);
    const foreign = await Warehouse.create({ companyId: id(), code: 'FOREIGN', name: 'Other company' });
    const archived = await Warehouse.create({ companyId, code: 'OLD', name: 'Closed', status: 'archived' });
    await assert.rejects(pack({ packagingWarehouseId: foreign._id }), { code: 'WAREHOUSE_NOT_FOUND' });
    await assert.rejects(pack({ campaignId: id() }), { code: 'CAMPAIGN_NOT_FOUND' });
    await assert.rejects(pack({ warehouseId: archived._id, packagingWarehouseId: warehouse._id }),
      { code: 'WAREHOUSE_NOT_FOUND' });
    await ManufacturingRecipe.updateOne({ _id: recipeId }, { effectiveFrom: new Date('2027-01-01') });
    await assertHeld('future-bom', await send('future-bom', 1, 'FUTURE-BOM'));
    // Reject foreign components even when the same BOM also has a valid local bag.
    const foreignBag = (await ItemMaster.collection.insertOne({
      ...originalBag, _id: id(), companyId: foreign.companyId,
    })).insertedId;
    await ManufacturingRecipe.updateOne({ _id: recipeId }, {
      $set: { effectiveFrom: null },
      $push: { components: { itemId: foreignBag, quantity: 1, uom: 'nos', stage: 'PACKING' } },
    });
    await assert.rejects(pack({}), { code: 'GATEWAY_PLASTIC_BAG_COMPONENT_INVALID' });
    assert.equal(await InventoryTransaction.countDocuments({ companyId, type: 'CONVERSION' }), 5);
    assert.equal(await InventorySerial.countDocuments({ companyId, qualityStatus: 'ACCEPTED' }), 5);

    const stripSpec = { productCode: 4, temperatureValue: 1425, densityValue: 128, sizeCode: 2 };
    const strip = (await ItemMaster.collection.insertOne({
      ...common, sku: 'STRIP', name: 'Module Strip', familyId: await family('MODULE_STRIP'),
      baseUom: 'nos', catchUom: 'kg', catchMode: 'MEASURED', trackingPolicy: { lotTracked: true },
      capabilities: { inventory: true, manufacturable: true, consumable: true },
      attributes: gatewayIdentityForRecord({ ...stripSpec, moduleStripCount: 2 }).attributes,
    })).insertedId;
    const module = (await ItemMaster.collection.insertOne({
      ...common, sku: 'MODULE', name: 'Finished Module', itemClassId: finishedClass, familyId: await family('MODULE', finishedClass),
      baseUom: 'nos', catchMode: 'NONE', trackingPolicy: { lotTracked: true },
      capabilities: { inventory: true, manufacturable: true },
      attributes: gatewayIdentityForRecord(stripSpec).attributes,
    })).insertedId;
    const manualInput = { receiptMode: 'PRODUCTION', itemId: module, campaignId: campaign._id,
      warehouseId: warehouse._id, manufacturedAt: at, manualReason: 'Manual test', quantity: 1, idempotencyKey: 'module-test' };
    await assert.rejects(postManualProductionReceipt(companyId, null, manualInput), { code: 'FINISHED_GOOD_BOM_REQUIRED' });
    const legacy = await ProductionBlanketRoll.create({
      ...stripSpec, companyId, campaign: campaign._id, gatewayId: 'test-pi',
      at, recordId: 'legacy-module', scaleNo: 1, weightKg: 13, statusOk: true,
    });
    const legacyPosting = await postAndLinkGatewayInventory({ document: legacy, warehouseId: warehouse._id });
    assert.equal(legacyPosting.familyCode, 'MODULE', legacyPosting.message);
    assert.equal(String(legacyPosting.itemId), String(module));
    assert.equal((await InventoryLot.findOne({ companyId, itemId: module }).lean()).onHandQuantity, 1);

    const sendStrip = () => ingestBlanketBatch({
      companyId,
      payload: {
        gatewayId: 'test-pi',
        records: [{ recordId: 'strip-bundle', scaleNo: 1, productCode: 4, temperature: 1425,
          density: 128, sizeCode: 2, weight: 15.25, status: 1, at }],
      },
    }).then(response => response.recordResults[0]);
    const stripPosting = await sendStrip();
    assert.equal(stripPosting.inventoryStatus, 'POSTED', stripPosting.message);
    assert.equal(stripPosting.printStatus, 'NOT_APPLICABLE');
    assert.equal((await sendStrip()).storageStatus, 'DUPLICATE');
    const stripCapture = await ProductionBlanketRoll.findOne({ companyId, recordId: 'strip-bundle' }).lean();
    assert.equal(stripCapture.moduleStripCount, 2);
    const stripLot = await InventoryLot.findOne({ companyId, itemId: strip }).lean();
    assert.equal(stripLot.onHandQuantity, 2);
    assert.equal(stripLot.onHandCatchQuantity, 15.25);
    assert.equal(stripLot.processStatus, 'AVAILABLE');
    assert.equal(await InventoryTransaction.countDocuments({ companyId, type: 'CONVERSION' }), 5);
    assert.equal(await InventorySerial.countDocuments({ companyId, itemId: strip }), 0);

    const etItem = (await ItemMaster.collection.insertOne({
      ...common, sku: 'ET', name: 'Test ET', familyId: await family('ET'),
      baseUom: 'kg', catchMode: 'NONE', capabilities: { inventory: true, manufacturable: true },
      attributes: gatewayIdentityForRecord({ productCode: 5, temperatureValue: 1260 }).attributes,
    })).insertedId;
    const [et] = await sendBatch('dimensionless-et', [{
      ...record('dimensionless-et', 0, '', {}), scaleNo: 3, productCode: 5, density: 0,
    }]);
    assert.equal(et.inventoryStatus, 'POSTED', et.message);
    assert.equal(et.printStatus, 'NOT_APPLICABLE');
    const etCapture = await ProductionBlanketRoll.findOne({ companyId, recordId: 'dimensionless-et' }).lean();
    assert.equal(etCapture.sizeCode, undefined);
    assert.equal(etCapture.dimensions, undefined);
    assert.equal((await InventoryLot.findOne({ companyId, itemId: etItem }).lean()).onHandQuantity, 12.345);

    // A manual fallback for weighed rolls must also issue the exact inner bag once.
    await ManufacturingRecipe.updateOne({ _id: recipeId }, { $pull: { components: { itemId: foreignBag } } });
    const manualRolls = { ...manualInput, itemId: roll, quantity: 2, lotNo: 'MANUAL-PAIR',
      units: [{ catchQuantity: 13.75 }, { catchQuantity: 13.5 }], idempotencyKey: 'manual-pair' };
    const postedManual = await postManualProductionReceipt(companyId, null, manualRolls);
    const repeatedManual = await postManualProductionReceipt(companyId, null, manualRolls);
    const manualBagIssue = postedManual.transaction.entries.find(row => row.direction === 'OUT');
    assert.equal(String(manualBagIssue.itemId), String(bag));
    assert.equal(manualBagIssue.quantity, 2);
    assert.equal(postedManual.serials.length, 2);
    assert.equal(repeatedManual.duplicate, true);
    assert.equal(String(repeatedManual.transaction._id), String(postedManual.transaction._id));

    // The gateway reads option codes for its configured company and the selected SKU.
    await ItemPackingOption.create([
      { companyId, itemId: roll, choiceCode: 10, unitsPerPack: 1, active: true },
      { companyId, itemId: roll, choiceCode: 21, unitsPerPack: 2, active: false },
      { companyId: id(), itemId: roll, choiceCode: 31, unitsPerPack: 2, active: true },
    ]);
    const priorCompany = process.env.GATEWAY_COMPANY_ID;
    try {
      process.env.GATEWAY_COMPANY_ID = String(companyId);
      const response = { status(n) { assert.equal(n, 200); return this; }, json(payload) { return payload.data; } };
      const setup = await gatewayPackingOptions({ params: { sku: 'roll' } }, response);
      assert.equal(setup.sku, 'ROLL');
      assert.deepEqual(setup.options.map(row => [row.choiceCode, row.unitsPerPack, row.revision, row.outerSku]),
        [[10, 1, 1, null]]);
      const sleeve = (await ItemMaster.collection.insertOne({
        ...common, name: 'Board sleeve', sku: 'SLEEVE-SMALL', familyId: await family('SLEEVE'),
        status: 'draft', baseUom: 'nos', capabilities: { inventory: true, consumable: true },
      })).insertedId;
      const configureSleeve = () => savePackingOption(companyId, null, roll, {
        packingItemId: sleeve, unitsPerPack: 3, active: true, expectedRevision: 0,
      });
      const gatewayLookup = () => gatewayPackingOptions({ params: { sku: 'roll' } }, response);
      await assert.rejects(configureSleeve(), { code: 'PACKING_MATERIAL_MISMATCH' });
      assert.equal((await gatewayLookup()).options.length, 1);
      await ItemMaster.updateOne({ _id: sleeve }, { status: 'active' });
      const option = await configureSleeve();
      const live = (await gatewayLookup()).options.find(row => String(row.packingOptionId) === String(option._id));
      assert.equal(live.packingSku, 'SLEEVE-SMALL');
      assert.equal(live.outerSku, 'SLEEVE-SMALL');
      assert.equal(live.baseOnly, false);
      const withSelection = (recordId, packingChoiceCode, unitsPerPack) => ({
        ...record(recordId, 1, recordId), packingChoiceCode, unitsPerPack,
      });
      await postReceipt(companyId, null, { itemId: bag, warehouseId: warehouse._id, quantity: 12,
        unitCost: 20, lotNo: 'HMI-BAGS', idempotencyKey: 'hmi-bag-stock' });
      const hmiRecord = { ...withSelection('hmi-match', live.choiceCode, 3), packingGroupId: 'outer-1', packingMemberNo: 1 };
      const rows = [hmiRecord, withSelection('hmi-capacity', live.choiceCode, 9),
        withSelection('hmi-foreign', 31, 2), withSelection('hmi-partial', live.choiceCode, -1),
        withSelection('hmi-unset', 0, 0),
        { ...withSelection('hmi-bad-position', live.choiceCode, 3), packingGroupId: 'outer-malformed', packingMemberNo: 4 },
        { ...withSelection('hmi-bad-group-id', live.choiceCode, 3), packingGroupId: 'x'.repeat(81), packingMemberNo: 1 }];
      const posted = await sendBatch('hmi-selection', rows);
      assert.ok(posted.every(row => row.printStatus === 'READY' && row.inventoryStatus === 'POSTED'));
      const capture = recordId => ProductionBlanketRoll.findOne({ companyId, recordId }).lean();
      const matched = await capture(hmiRecord.recordId);
      assert.equal(matched.packingChoiceCode, live.choiceCode);
      assert.equal(matched.unitsPerPack, 3);
      assert.deepEqual(matched.packingSelection, { status: 'MATCHED', itemId: roll,
        packingOptionId: option._id, revision: option.revision, packingItemId: sleeve, baseOnly: false });
      assert.equal(matched.packingGroupId, 'outer-1');
      assert.equal(matched.packingMemberNo, 1);
      assert.equal(matched.packingGroupStatus, 'READY');
      assert.ok(matched.packingGroupNextAttemptAt instanceof Date);
      assert.equal(posted[0].packingGroupStatus, 'READY');
      assert.equal(posted[5].packingGroupStatus, 'REVIEW_REQUIRED');
      assert.ok(posted[5].packingGroupError);
      assert.equal(posted[6].packingGroupStatus, 'REVIEW_REQUIRED');
      assert.equal((await capture('hmi-bad-group-id')).packingGroupId, undefined);
      const mismatched = await capture('hmi-capacity');
      assert.equal(mismatched.packingSelection.status, 'REVIEW_REQUIRED');
      assert.equal(mismatched.packingChoiceAlertPending, true);
      assert.ok(!mismatched.bomAlertPending);
      assert.ok(!matched.packingChoiceAlertPending);
      assert.equal(posted[1].printJob.data.serialNo, mismatched.inventorySerialNo);
      assert.equal(posted[1].printJob.data.weight.value, mismatched.weightKg);
      const mismatchReceipt = await InventoryTransaction.findById(mismatched.inventoryTransactionId).lean();
      assert.equal(String(mismatchReceipt.recipeId), String(recipeId));
      assert.deepEqual(mismatchReceipt.entries.map(entry => [entry.direction, String(entry.itemId), entry.quantity]),
        [['OUT', String(bag), 1], ['IN', String(roll), 1]], 'charge only the active BOM bag and receive the roll');
      await queuePendingGatewayPackingChoiceAlerts();
      assert.ok(await OperationsAlert.exists({ companyId, source: 'packing', channel: 'push' }));
      const [unmatchedReplay] = await sendBatch('unmatched-again', [rows[1]]);
      assert.deepEqual(unmatchedReplay.printJob, posted[1].printJob);
      assert.ok(!(await capture('hmi-capacity')).packingChoiceAlertPending);
      assert.equal(await InventoryTransaction.countDocuments({ companyId, referenceId: String(mismatched._id) }), 1);
      assert.equal((await capture('hmi-foreign')).packingSelection.status, 'REVIEW_REQUIRED');
      const partial = await capture('hmi-partial');
      assert.equal(partial.unitsPerPack, -1);
      assert.equal(partial.packingSelection.status, 'REVIEW_REQUIRED');
      assert.equal((await capture('hmi-unset')).packingSelection, undefined);
      const [upgradedRetry] = await sendBatch('hmi-upgrade', [withSelection('hmi-unset', live.choiceCode, 3)]);
      assert.equal(upgradedRetry.storageStatus, 'DUPLICATE');
      assert.deepEqual(upgradedRetry.printJob, posted[4].printJob);
      assert.equal((await capture('hmi-unset')).packingSelection, undefined);
      assert.equal(await InventoryTransaction.countDocuments({ companyId, 'entries.itemId': sleeve }), 0);
      await ItemMaster.updateOne({ _id: sleeve }, { status: 'blocked' });
      assert.equal((await gatewayLookup()).options.length, 1);
      const [repeat, conflict, unavailable, changedMember, changedGroup] = await sendBatch('hmi-replay', [
        hmiRecord, { ...hmiRecord, unitsPerPack: 2 }, withSelection('hmi-blocked', live.choiceCode, 3),
        { ...hmiRecord, packingMemberNo: 2 }, { ...hmiRecord, packingGroupId: 'other' },
      ]);
      assert.deepEqual(repeat.printJob, posted[0].printJob);
      assert.equal(conflict.code, 'GATEWAY_PACKING_SELECTION_CONFLICT');
      assert.equal(conflict.accepted, false);
      assert.equal(conflict.retryable, false);
      assert.equal(conflict.printJob, null);
      for (const changed of [changedMember, changedGroup]) {
        assert.equal(changed.code, 'GATEWAY_PACKING_SELECTION_CONFLICT');
        assert.equal(changed.accepted, false);
        assert.equal(changed.printJob, null);
      }
      assert.deepEqual((await capture(hmiRecord.recordId)).packingSelection, matched.packingSelection);
      assert.equal(unavailable.printStatus, 'READY');
      assert.equal((await capture('hmi-blocked')).packingSelection.status, 'REVIEW_REQUIRED');

      await ItemMaster.updateOne({ _id: sleeve }, { status: 'active' });
      const member = (group, position, recordId) => ({
        ...hmiRecord, recordId, packingGroupId: group, packingMemberNo: position,
      });
      const packTxs = () => InventoryTransaction.find({ companyId, referenceType: 'APPROVED_PACKING' }).lean();
      // A bounded pass also drains previously captured invalid-group signals.
      const drainPacking = async () => {
        for (let i = 0; i < 20; i++) {
          if (!await processGatewayPackingGroup()) return;
        }
        assert.fail('packing work did not drain');
      };
      const third = member('outer-1', 3, 'outer-1-third');
      const secondMember = member('outer-1', 2, 'outer-1-second');
      assert.equal((await sendBatch('third-first', [third]))[0].printStatus, 'READY');
      await drainPacking();
      assert.match((await capture(third.recordId)).packingGroupError, /2\/3/);
      assert.equal((await capture(third.recordId)).packingGroupNextAttemptAt, undefined);
      const secondResult = (await sendBatch('second-last', [secondMember]))[0];
      assert.equal(secondResult.printStatus, 'READY');
      // A shortage only defers the outer. The three roll receipts and labels exist.
      await processGatewayPackingGroup();
      assert.match((await capture(third.recordId)).packingGroupError, /insufficient/i);
      assert.equal((await packTxs()).length, 0);
      await postReceipt(companyId, null, { itemId: sleeve, warehouseId: warehouse._id,
        quantity: 2, unitCost: 1, lotNo: 'SLEEVE-STOCK', idempotencyKey: 'sleeve-in' });
      const later = new Date(Date.now() + 360_000);
      await Promise.all([processGatewayPackingGroup(later), processGatewayPackingGroup(later)]);
      const [closure] = await packTxs();
      assert.equal((await packTxs()).length, 1);
      assert.equal(closure.packing.unitsPerPack, 3);
      assert.equal(closure.entries.filter(entry => entry.direction === 'OUT' && String(entry.itemId) === String(sleeve))[0].quantity, 1);
      assert.equal(closure.entries.find(entry => entry.direction === 'IN').serialIds.length, 3);
      assert.equal((await capture(hmiRecord.recordId)).packingGroupStatus, 'CLOSED');
      assert.equal(String((await capture(hmiRecord.recordId)).packingGroupTransactionId), String(closure._id));
      const [closedReplay] = await sendBatch('closed-replay', [secondMember]);
      assert.deepEqual(closedReplay.printJob, secondResult.printJob);
      // A replay of an already committed group relinks the verified transaction.
      await ProductionBlanketRoll.updateMany({ companyId, packingGroupId: 'outer-1' }, {
        $set: { packingGroupStatus: 'READY', packingGroupNextAttemptAt: new Date(0) },
      });
      await processGatewayPackingGroup();
      assert.equal((await capture(third.recordId)).packingGroupStatus, 'CLOSED');
      assert.equal((await packTxs()).length, 1);

      await postReceipt(companyId, null, { itemId: bag, warehouseId: warehouse._id, quantity: 8,
        unitCost: 20, lotNo: 'MORE-HMI-BAGS', idempotencyKey: 'more-hmi-bag-stock' });
      await sendBatch('bad-members', [member('conflict', 1, 'first-id'), member('conflict', 1, 'other-id')]);
      await processGatewayPackingGroup();
      assert.equal((await capture('first-id')).packingGroupStatus, 'REVIEW_REQUIRED');
      assert.match((await capture('other-id')).packingGroupError, /repeated roll position/);
      await sendBatch('first-parked', [member('parked', 1, 'parked-first')]);
      await drainPacking();
      assert.equal((await capture('parked-first')).packingGroupNextAttemptAt, undefined);
      await sendBatch('later-invalid', [member('parked', 4, 'parked-invalid')]);
      await drainPacking();
      assert.equal((await capture('parked-first')).packingGroupStatus, 'REVIEW_REQUIRED');
      assert.ok((await capture('parked-first')).packingGroupError);
      await sendBatch('stale-option', [1, 2, 3].map(slot => member('stale', slot, `stale-${slot}`)));
      await ItemPackingOption.updateOne({ _id: option._id }, { $inc: { revision: 1 } });
      await processGatewayPackingGroup();
      assert.equal((await capture('stale-1')).packingGroupStatus, 'REVIEW_REQUIRED');
      assert.equal((await capture('stale-1')).packingChoiceAlertPending, true);
      assert.equal((await packTxs()).length, 1);
    } finally {
      if (priorCompany === undefined) delete process.env.GATEWAY_COMPANY_ID;
      else process.env.GATEWAY_COMPANY_ID = priorCompany;
    }

    const revision = await createRecipe(companyId, null, {
      bomId: recipeId, outputItemId: roll, basisQuantity: 1,
      components: [{ itemId: otherBag, quantity: 1, stage: 'PACKING' }],
    });
    await activateRecipe(companyId, revision, null);
    await postReceipt(companyId, null, { itemId: otherBag, warehouseId: warehouse._id, quantity: 6,
      unitCost: 20, lotNo: 'ALTERNATE-BAGS', idempotencyKey: 'alternate-bags' });
    const changedRolls = await sendBatch('bag-revision-in-batch', [
      record('new-bag-one', 1, 'BOM-PACK'), record('new-bag-two', 1, 'BOM-PACK'),
    ]);
    assert.ok(changedRolls.every(row => row.inventoryStatus === 'POSTED' && row.printStatus === 'READY'));
    const changedCapture = await ProductionBlanketRoll.findOne({ companyId, recordId: 'new-bag-one' }).lean();
    const changedReceipt = await InventoryTransaction.findById(changedCapture.inventoryTransactionId).lean();
    const changedLot = await InventoryLot.findById(changedReceipt.entries.find(entry => entry.direction === 'IN').lotId).lean();
    const originalLot = await InventoryLot.findById(bomLot._id).lean();
    assert.notEqual(changedLot.lotNo, originalLot.lotNo);
    assert.deepEqual([originalLot.originalQuantity, originalLot.packagingComponents[0].itemId], [1, bag]);
    assert.deepEqual([changedLot.originalQuantity, changedLot.packagingComponents[0].itemId], [2, otherBag]);

    const box = (await ItemMaster.collection.insertOne({
      ...common, sku: 'TWO-ROLL-BOX', name: 'Corrugated Box', familyId: await family('BOX'),
      attributes: [{ code: 'brand_type', normalizedValue: 'plain' }],
      baseUom: 'nos', capabilities: { inventory: true, consumable: true },
    })).insertedId;
    const boxOption = await savePackingOption(companyId, null, roll, {
      packingItemId: box, hmiPackingType: 5, unitsPerPack: 2, expectedRevision: 0, active: true,
    });
    await postReceipt(companyId, null, { itemId: box, warehouseId: warehouse._id, quantity: 2,
      unitCost: 4, lotNo: 'BOXES', idempotencyKey: 'two-roll-box-stock' });
    const weighRoll = async (groupId, member, weight) => {
      const recordId = `${groupId}-${member}`;
      const [result] = await sendBatch(recordId, [{
        ...record(recordId, 1, groupId), weight, packingTypeCode: 5,
        unitsPerPack: 2, packingGroupId: groupId, packingMemberNo: member,
      }]);
      return result;
    };
    const checkLabel = (result, weight) => {
      assert.equal(result.inventoryStatus, 'POSTED', result.message);
      assert.equal(result.printStatus, 'READY', result.message);
      assert.equal(result.printJob.data.weight.value, weight);
      return result.printJob.data.serialNo;
    };
    const packingStock = async () => Promise.all([otherBag, box].map(async itemId =>
      (await InventoryLot.findOne({ companyId, warehouseId: warehouse._id, itemId }).lean()).onHandQuantity));
    const firstSerial = checkLabel(await weighRoll('BOX-ACTIVE', 1, 12.1), 12.1);
    const firstWeighing = await ProductionBlanketRoll.findOne({ companyId, recordId: 'BOX-ACTIVE-1' }).lean();
    assert.equal(firstWeighing.packingTypeCode, 5);
    assert.equal(firstWeighing.packingSelection.choiceCode, boxOption.choiceCode);
    assert.equal(String(firstWeighing.packingSelection.packingItemId), String(box));
    await processGatewayPackingGroup();
    assert.deepEqual(await packingStock(), [3, 2], 'one bag issued while waiting for roll two');
    const secondSerial = checkLabel(await weighRoll('BOX-ACTIVE', 2, 12.6), 12.6);
    assert.notEqual(firstSerial, secondSerial);
    await processGatewayPackingGroup();
    assert.deepEqual(await packingStock(), [2, 1], 'one bag per roll and one box per complete pair');
    assert.equal(await ProductionBlanketRoll.countDocuments({ companyId, packingGroupId: 'BOX-ACTIVE', packingGroupStatus: 'CLOSED' }), 2);

    await ManufacturingRecipe.updateOne({ _id: revision }, { status: 'DRAFT' });
    await ItemPackingOption.updateOne({ _id: boxOption._id }, { active: false });
    const draftFirst = await assertHeld('BOX-DRAFT-1', await weighRoll('BOX-DRAFT', 1, 12.2));
    const draftSecond = await assertHeld('BOX-DRAFT-2', await weighRoll('BOX-DRAFT', 2, 12.4));
    assert.equal(draftFirst.packingSelection.status, 'PENDING');
    await processGatewayPackingGroup();
    assert.deepEqual(await packingStock(), [2, 1], 'draft-only BOM leaves both bags and the box available');
    await ItemPackingOption.updateOne({ _id: boxOption._id }, { active: true });
    await activateRecipe(companyId, revision, null);
    await ProductionBlanketRoll.updateMany({ _id: { $in: [draftFirst._id, draftSecond._id] } }, {
      $set: { 'inventoryRecovery.nextAttemptAt': new Date(0) },
    });
    assert.equal((await reconcilePendingGatewayInventory({ companyId })).posted, 2);
    const correctedFirst = await weighRoll('BOX-DRAFT', 1, 12.2);
    const correctedSecond = await weighRoll('BOX-DRAFT', 2, 12.4);
    assert.notEqual(checkLabel(correctedFirst, 12.2), checkLabel(correctedSecond, 12.4));
    assert.equal(correctedFirst.storageStatus, 'DUPLICATE');
    assert.equal(correctedSecond.storageStatus, 'DUPLICATE');
    assert.deepEqual(await packingStock(), [0, 1], 'recovery issues one configured bag for each original weighing');
    await processGatewayPackingGroup();
    assert.deepEqual(await packingStock(), [0, 0], 'the original group closes with one approved box');
    assert.equal(await ProductionBlanketRoll.countDocuments({ companyId, packingGroupId: 'BOX-DRAFT', packingGroupStatus: 'CLOSED' }), 2);
    assert.deepEqual((await weighRoll('BOX-DRAFT', 2, 12.4)).printJob, correctedSecond.printJob);

    // Ordinary bag-only production needs no configured packing option for its BOM bag.
    // An unknown outer choice still labels the roll and charges only the BOM.
    await ItemPackingOption.updateMany({ companyId, itemId: roll, choiceCode: 10 }, { active: false });
    await postReceipt(companyId, null, { itemId: otherBag, warehouseId: warehouse._id, quantity: 2,
      unitCost: 20, lotNo: 'ALTERNATE-BAGS', idempotencyKey: 'hmi-base-stock' });
    const [bagOnly, unknown] = await sendBatch('hmi-base-and-unmatched', [
      { ...record('hmi-plastic-only', 1, 'BASE'), weight: 12.0, packingTypeCode: 1, unitsPerPack: 1 },
      { ...record('hmi-unknown-outer', 1, 'BASE'), weight: 12.5, packingTypeCode: 99, unitsPerPack: 2 },
    ]);
    checkLabel(bagOnly, 12.0);
    checkLabel(unknown, 12.5);
    const baseRow = await ProductionBlanketRoll.findOne({ companyId, recordId: 'hmi-plastic-only' }).lean();
    assert.equal(baseRow.packingSelection.baseOnly, true);
    assert.equal(baseRow.packingSelection.status, 'MATCHED');
    assert.ok(!baseRow.packingChoiceAlertPending);
    const unknownRow = await ProductionBlanketRoll.findOne({ companyId, recordId: 'hmi-unknown-outer' }).lean();
    assert.equal(unknownRow.packingSelection.status, 'REVIEW_REQUIRED');
    assert.equal(unknownRow.packingChoiceAlertPending, true);
    await queuePendingGatewayPackingChoiceAlerts();
    assert.ok(await OperationsAlert.exists({ companyId, source: 'packing', body: /HMI code 99 and units per pack 2/ }));
    assert.deepEqual(await packingStock(), [0, 0]);

    // Before the BOM hold was introduced, a loose receipt might already have
    // committed just before the gateway process stopped, leaving its weighing unlinked.
    await ManufacturingRecipe.updateOne({ _id: revision }, { status: 'DRAFT' });
    const legacyWeighing = await assertHeld('legacy-loose', await send('legacy-loose', 1, 'LEGACY'));
    const legacyInput = buildGatewayInventoryReceiptInput({
      ...legacyWeighing, productionId: legacyWeighing._id, campaignId: campaign._id,
      warehouseId: warehouse._id, item: await ItemMaster.findById(roll).lean(),
    });
    const legacyReceipt = await postReceipt(companyId, null, legacyInput);
    await InventoryTransaction.collection.updateOne({ _id: legacyReceipt.transaction._id }, { $set: { basePackingNeedsReview: true } });
    await ProductionBlanketRoll.updateOne({ _id: legacyWeighing._id }, {
      $set: { 'inventoryRecovery.nextAttemptAt': new Date(0) },
    });
    const legacyReplay = await send('legacy-loose', 1, 'LEGACY');
    assert.equal(legacyReplay.printJob.data.serialNo, legacyReceipt.serials[0].serialNo);
    assert.equal(await InventoryTransaction.countDocuments({ companyId, referenceId: String(legacyWeighing._id) }), 1);
    assert.deepEqual(await packingStock(), [0, 0]);

    const oldEmpty = await ProductionBlanketRoll.create({
      companyId, campaign: campaign._id, gatewayId: 'test-pi', productCode: 1, scaleNo: 1,
      at, recordId: 'legacy-empty', weightKg: 0.05, statusOk: true, sizeCode: 1,
      temperatureValue: 1260, densityValue: 128,
    });
    const heldEmpty = await postAndLinkGatewayInventory({ document: oldEmpty, warehouseId: warehouse._id });
    assert.equal(heldEmpty.posted, false);
    assert.equal(heldEmpty.printJob, null);
    const heldState = await ProductionBlanketRoll.findById(oldEmpty._id).lean();
    assert.equal(heldState.inventoryRecovery.reviewRequired, true);
    assert.equal(heldState.inventoryRecovery.nextAttemptAt, null);
    assert.equal(heldState.inventoryRecovery.failureCode, 'GATEWAY_EMPTY_BLANKET_WEIGHT');
    assert.equal(await InventoryTransaction.countDocuments({ companyId, referenceId: String(oldEmpty._id) }), 0);

    const alreadyPosted = await ProductionBlanketRoll.create({
      companyId, campaign: campaign._id, gatewayId: 'test-pi', productCode: 1, scaleNo: 1,
      at, recordId: 'legacy-posted-empty', weightKg: 0.05, statusOk: true, sizeCode: 1,
      temperatureValue: 1260, densityValue: 128, inventoryStatus: 'POSTED', inventoryPosted: true,
    });
    const [replayed] = await sendBatch('replay-old-empty', [{ ...record('legacy-posted-empty'), weight: 0.05 }]);
    assert.equal(replayed.accepted, true);
    assert.equal(replayed.storageStatus, 'DUPLICATE');
    assert.equal(replayed.inventoryStatus, 'POSTED');
    assert.equal(replayed.printJob, null);
    assert.equal(replayed.printStatus, 'NOT_APPLICABLE');
    assert.equal((await ProductionBlanketRoll.findById(alreadyPosted._id)).updatedAt.getTime(), alreadyPosted.updatedAt.getTime());
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
