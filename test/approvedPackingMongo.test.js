import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import ItemMaster from '../models/ItemMaster.js';
import ItemPackingOption from '../models/ItemPackingOption.js';
import ItemClass from '../models/ItemClass.js';
import ItemFamily from '../models/ItemFamily.js';
import Warehouse from '../models/Warehouse.js';
import InventoryLot from '../models/InventoryLot.js';
import InventoryCostBalance from '../models/InventoryCostBalance.js';
import InventorySerial from '../models/InventorySerial.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ManufacturingRecipe from '../models/ManufacturingRecipe.js';
import { savePackingOption, approvedPackingKey } from '../services/itemPackingOptionService.js';
import { postApprovedPacking, postReceipt, postTransfer, postBlanketPacking } from '../services/inventoryService.js';
import {
  activateRecipe, advanceBoardLot, createProductionOrder, createRecipe, drawBoard, inspectBoardLot,
  packBoardLot, releaseProductionOrder,
} from '../services/manufacturingService.js';
import { generateInventorySerial } from '../utils/serialNumber.js';

test('pack closure preserves stock, serial weights and exact approved packaging across retries and transfers', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
  timeout: 30000,
}, async () => {
  const companyId = new mongoose.Types.ObjectId();
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_closed_packs_${companyId}?replicaSet=orient_dispatch_test`,
    { serverSelectionTimeoutMS: 5000 });
  const insert = async (model, row) => (await model.collection.insertOne({ companyId, ...row })).insertedId;
  try {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const warehouseId = await insert(Warehouse, { code: 'FG', status: 'active' });
    const secondWarehouse = await insert(Warehouse, { code: 'FG2', status: 'active' });
    const fg = await insert(ItemClass, { code: 'FINISHED_GOOD' });
    const packaging = await insert(ItemClass, { code: 'PACKAGING' });
    const item = async (family, sku, fields) => {
      const itemClassId = fields.manufacturable ? fg : packaging;
      const familyId = await insert(ItemFamily, { code: family, itemClassId, status: 'active' });
      return insert(ItemMaster, { sku, name: sku, itemClassId, familyId, status: 'active', baseUom: fields.baseUom || 'nos',
        attributes: [{ code: 'brand_type', normalizedValue: 'plain' }], catchMode: 'NONE',
        capabilities: { inventory: true, consumable: !fields.manufacturable, manufacturable: Boolean(fields.manufacturable) }, ...fields });
    };
    const bag = await item('PLASTIC_BAG', 'PB', {});
    const box = await item('BOX', 'BX', {});
    const { familyId: boxFamilyId } = await ItemMaster.findById(box).select('familyId').lean();
    const boardBox = await insert(ItemMaster, { sku: 'BX-BOARD-PLAIN', name: 'Box plain', status: 'active', attributeFingerprint: 'board-size',
      itemClassId: packaging, familyId: boxFamilyId, baseUom: 'nos', catchMode: 'NONE',
      attributes: [{ code: 'brand_type', normalizedValue: 'plain' }], capabilities: { inventory: true, consumable: true } });
    const rawClass = await insert(ItemClass, { code: 'PURCHASED_MATERIAL' });
    const rawFamily = await insert(ItemFamily, { code: 'BOARD_FIBRE', itemClassId: rawClass, status: 'active' });
    const raw = await insert(ItemMaster, { sku: 'BOARD-FIBRE', name: 'Board fibre', status: 'active',
      itemClassId: rawClass, familyId: rawFamily, baseUom: 'kg', catchMode: 'NONE', capabilities: { inventory: true, consumable: true } });
    const blanket = await item('BLANKET', 'BL', { baseUom: 'roll', catchUom: 'kg', catchMode: 'MEASURED', manufacturable: true, trackingPolicy: { serialTracked: true } });
    const board = await item('BOARD', 'BD', { manufacturable: true });
    const strip = await item('MODULE_STRIP', 'MS', { manufacturable: true });
    await insert(ManufacturingRecipe, { outputItemId: blanket, status: 'ACTIVE', revision: 1, basisQuantity: 1,
      components: [{ itemId: bag, quantity: 1, uom: 'nos', stage: 'PACKING' }] });
    await insert(ManufacturingRecipe, { outputItemId: strip, status: 'ACTIVE', revision: 1, basisQuantity: 10,
      components: [{ itemId: bag, quantity: 1, uom: 'nos', stage: 'PACKING' }] });
    const save = (id, outerItemId, choiceCode, unitsPerPack) => savePackingOption(companyId, null, id, {
      choiceCode, unitsPerPack, outerItemId, expectedRevision: 0, active: true,
    });
    const opt = await save(blanket, box, 21, 2);
    const rawOnlyBom = { outputItemId: board, components: [{ itemId: raw, quantity: 2, stage: 'RELEASE' }] };
    await assert.rejects(createRecipe(companyId, null, rawOnlyBom), { code: 'BOARD_PACKING_MATERIAL_REQUIRED' });
    const boardOpt = await save(board, boardBox, 21, 4);
    const draftId = await createRecipe(companyId, null, rawOnlyBom);
    const boardBomId = await activateRecipe(companyId, draftId, null);
    assert.equal((await ManufacturingRecipe.findById(boardBomId)).status, 'ACTIVE');
    // Earlier configurations may still have base-only options in use by stock or orders.
    const [plasticOpt, stripOpt] = await ItemPackingOption.create([
      { companyId, itemId: blanket, packingItemId: bag, baseOnly: true, choiceCode: 10, unitsPerPack: 1, active: true },
      { companyId, itemId: strip, choiceCode: 10, unitsPerPack: 10, active: true },
    ]);
    const receive = async (itemId, lotNo, quantity, extra = {}) => (await postReceipt(companyId, null, {
      idempotencyKey: lotNo, warehouseId, itemId, lotNo, quantity, unitCost: 1, ...extra,
    })).transaction.entries[0].lotId;
    await receive(box, 'BOX-STOCK', 1);
    await receive(bag, 'BAG-STOCK', 1);
    const ids = [];
    for (const [weight, suffix] of [[12.7, 'A'], [14.55, 'B']]) {
      const lotId = await receive(blanket, 'BASE-' + suffix, 1, { catchQuantity: weight, processStatus: 'PACKED' });
      await InventoryLot.updateOne({ _id: lotId }, { $set: { packingKey: 'PACK-HISTORIC', packingLabel: 'Plastic Bag',
        packagingComponents: [{ itemId: bag, quantity: 1, uom: 'nos' }] } });
      const serialNo = generateInventorySerial();
      ids.push(serialNo);
      await InventorySerial.create({ companyId, itemId: blanket, serialNo, warehouseId, lotId,
        catchQuantity: weight, catchUom: 'kg', catchSource: 'PLC_PI' });
    }
    const post = input => postApprovedPacking(companyId, null, input);
    const req = { itemId: blanket, warehouseId, quantity: 2, packNo: 'T001', optionId: opt._id, revision: 1, serialNos: ids };
    await assert.rejects(post({ ...req, serialNos: [ids[0], ids[0]] }), { code: 'PACK_SERIALS_REQUIRED' });
    await assert.rejects(post({ ...req, quantity: 3 }), { code: 'PACK_CAPACITY_EXCEEDED' });
    await assert.rejects(postBlanketPacking(companyId, null, { ...req, idempotencyKey: 'legacy' }), { code: 'APPROVED_PACKING_REQUIRED' });
    await InventoryLot.updateOne({ companyId, lotNo: 'BASE-B' }, { $set: { packingKey: 'PACK-DISTINCT' } });
    await assert.rejects(post(req), { code: 'PACK_MIXED_SOURCE' });
    assert.equal(await InventoryTransaction.countDocuments({ companyId, referenceType: 'APPROVED_PACKING' }), 0);
    assert.equal((await InventoryCostBalance.findOne({ companyId, itemId: box })).quantity, 1);
    await InventoryLot.updateOne({ companyId, lotNo: 'BASE-B' }, { $set: { packingKey: 'PACK-HISTORIC' } });
    const simultaneous = await Promise.all([post(req), post({ ...req, serialNos: [...ids].reverse() })]);
    assert.equal(simultaneous.filter(result => !result.duplicate).length, 1);
    const tx = simultaneous[0].transaction;
    assert.equal(tx.referenceId, 'T001');
    assert.deepEqual(tx.entries.filter(e => e.direction === 'OUT').map(e => [String(e.itemId), e.quantity]),
      [[String(blanket), 2], [String(box), 1]]);
    assert.equal(await InventoryTransaction.countDocuments({ companyId, referenceType: 'APPROVED_PACKING' }), 1);
    const lot = await InventoryLot.findOne({ companyId, lotNo: 'PK-T001' }).lean();
    assert.equal(lot.packingKey, approvedPackingKey(opt._id, 1));
    assert.equal(lot.onHandCatchQuantity, 27.25);
    assert.equal(lot.onHandQuantity, 2);
    assert.equal(lot.parentLotIds.length, 2);
    assert.equal(await InventorySerial.countDocuments({ companyId, lotId: lot._id, serialNo: { $in: ids } }), 2);
    assert.equal((await InventoryCostBalance.findOne({ companyId, itemId: bag })).quantity, 1);
    assert.equal((await InventoryCostBalance.findOne({ companyId, itemId: blanket })).quantity, 2);
    await assert.rejects(post({ ...req, quantity: 1, serialNos: [ids[0]] }), { code: 'PACK_REFERENCE_IN_USE' });
    await assert.rejects(post({ ...req, packNo: 'T002' }), { code: 'PACK_SOURCE_MISMATCH' });
    const transfer = { itemId: blanket, fromWarehouseId: warehouseId, toWarehouseId: secondWarehouse, lotNo: lot.lotNo, quantity: 1 };
    await assert.rejects(postTransfer(companyId, null, { ...transfer, idempotencyKey: 'partial' }), { code: 'PACK_CONTENTS_INCOMPLETE' });
    const thirdWarehouse = await insert(Warehouse, { code: 'FG3', status: 'active' });
    const targets = [secondWarehouse, thirdWarehouse];
    const raced = await Promise.allSettled(targets.map((toWarehouseId, i) => postTransfer(companyId, null, {
      ...transfer, toWarehouseId, idempotencyKey: 'full-' + i, quantity: 2,
    })));
    assert.equal(raced.filter(row => row.status === 'fulfilled').length, 1);
    const winner = raced.findIndex(row => row.status === 'fulfilled');
    assert.equal(raced[1 - winner].reason.code, 'INSUFFICIENT_STOCK');
    const transferred = raced[winner].value.transaction.entries.find(row => row.direction === 'IN');
    assert.equal(transferred.catchQuantity, 27.25);
    assert.equal(await InventorySerial.countDocuments({ companyId, warehouseId: targets[winner], lotId: transferred.lotId, serialNo: { $in: ids } }), 2);
    assert.equal(await InventoryLot.countDocuments({ companyId, lotNo: lot.lotNo, warehouseId: targets[1 - winner] }), 0);
    assert.equal(await InventoryTransaction.countDocuments({ companyId, type: 'TRANSFER' }), 1);

    await receive(raw, 'BOARD-RAW', 10);
    const order = await createProductionOrder(companyId, null, { outputItemId: board, recipeId: boardBomId,
      plannedQuantity: 5, sourceWarehouseId: warehouseId, outputWarehouseId: warehouseId });
    await releaseProductionOrder(companyId, order._id, null);
    const drawn = await drawBoard(companyId, order._id, null, { quantity: 5, lotNo: 'DRAW-BOARD' });
    const drawnId = drawn.outputLotIds[0]._id;
    for (const toProcessStatus of ['DRYING', 'DRIED_AWAITING_QC']) {
      await advanceBoardLot(companyId, order._id, null, { lotId: drawnId, toProcessStatus });
    }
    const inspected = await inspectBoardLot(companyId, order._id, null, { lotId: drawnId, acceptedQuantity: 5 });
    const acceptedId = inspected.outputLotIds[0]._id;
    await advanceBoardLot(companyId, order._id, null, { lotId: acceptedId, toProcessStatus: 'EDGED' });
    const completed = await packBoardLot(companyId, order._id, null, { lotId: acceptedId });
    const repeated = await packBoardLot(companyId, order._id, null, { lotId: acceptedId });
    assert.equal(completed.status, 'COMPLETED');
    assert.deepEqual(repeated.outputLotIds.map(row => String(row._id)), completed.outputLotIds.map(row => String(row._id)));
    assert.equal(completed.outputLotIds.length, 1);
    const looseBoard = await InventoryLot.findById(completed.outputLotIds[0]._id).lean();
    assert.equal(looseBoard.processStatus, 'AVAILABLE');
    assert.equal(looseBoard.onHandQuantity, 5);
    assert.equal(looseBoard.packingKey, null);
    const completionTxs = await InventoryTransaction.find({ companyId, referenceType: 'BOARD_PACKING' }).lean();
    assert.equal(completionTxs.length, 1);
    assert.deepEqual(completionTxs[0].entries.map(row => [String(row.itemId), row.direction]), [[String(board), 'OUT'], [String(board), 'IN']]);
    const boardReq = { itemId: board, warehouseId, quantity: 3, packNo: 'T003', sourceLotNo: looseBoard.lotNo, optionId: boardOpt._id, revision: 1 };
    await assert.rejects(post(boardReq), { code: 'INSUFFICIENT_COST_BALANCE' });
    assert.equal((await InventoryLot.findOne({ companyId, lotNo: looseBoard.lotNo })).onHandQuantity, 5);
    await receive(boardBox, 'BOX-STOCK-2', 2);
    const boardPack = await post(boardReq);
    assert.equal(boardPack.transaction.entries.at(-1).quantity, 3);
    assert.equal(boardPack.transaction.entries[1].quantity, 1);
    assert.equal(String(boardPack.transaction.entries[1].itemId), String(boardBox));
    const repeatedPack = await post(boardReq);
    assert.equal(repeatedPack.duplicate, true);
    assert.equal(String(repeatedPack.transaction._id), String(boardPack.transaction._id));
    assert.equal((await InventoryCostBalance.findOne({ companyId, itemId: boardBox })).quantity, 1);
    assert.equal((await InventoryLot.findOne({ companyId, lotNo: looseBoard.lotNo })).onHandQuantity, 2);
    const repack = { ...boardReq, packNo: 'REPLACEMENT', repack: true, sourceLotNo: 'PK-T003' };
    await assert.rejects(post({ ...repack, quantity: 1 }), { code: 'PACK_CONTENTS_INCOMPLETE' });
    await post(repack);
    assert.equal((await InventoryCostBalance.findOne({ companyId, itemId: box })).quantity, 0);

    assert.equal((await InventoryCostBalance.findOne({ companyId, itemId: boardBox })).quantity, 0);
    const loose = await receive(blanket, 'LOOSE', 1, { catchQuantity: 15 });
    const serialNo = generateInventorySerial();
    await InventorySerial.create({ companyId, itemId: blanket, warehouseId, lotId: loose, serialNo, catchQuantity: 15, catchUom: 'kg', catchSource: 'MANUAL' });
    const base = await post({ ...req, packNo: 'PB1', optionId: plasticOpt._id, quantity: 1, serialNos: [serialNo] });
    assert.equal(String(base.transaction.entries[1].itemId), String(bag));
    assert.equal((await InventoryCostBalance.findOne({ companyId, itemId: bag })).quantity, 0);

    await receive(bag, 'STRIP-BAG-STOCK', 1);
    await receive(strip, 'STRIP-LOT', 3);
    const stripReq = { itemId: strip, warehouseId, quantity: 3, packNo: 'STRIP-1', sourceLotNo: 'STRIP-LOT', optionId: stripOpt._id, revision: 1 };
    const stripPack = await post(stripReq);
    assert.equal(String(stripPack.transaction.entries[1].itemId), String(bag));
    assert.equal(stripPack.transaction.entries[1].quantity, 1);
    assert.equal(stripPack.transaction.entries.at(-1).quantity, 3);

    const saveDirect = (packingItemId, current = {}) => savePackingOption(companyId, null, blanket, {
      packingItemId, unitsPerPack: 1, active: true, optionId: current._id, expectedRevision: current.revision || 0,
    });
    await assert.rejects(saveDirect(bag), { code: 'PACKING_MATERIAL_IN_BOM' });
    const alternate = await insert(ItemMaster, { sku: 'PB-LARGE', name: 'Plastic Bag', status: 'active',
      attributeFingerprint: 'large', familyId: (await ItemMaster.findById(bag)).familyId, itemClassId: packaging,
      baseUom: 'nos', capabilities: { inventory: true, consumable: true } });
    const outerBag = await saveDirect(alternate);
    const oneRoll = { ...req, quantity: 1, serialNos: [serialNo], revision: 1 };
    await receive(alternate, 'OUTER-BAG-STOCK', 1);
    const bagged = await post({ ...oneRoll, packNo: 'EXTRA-BAG', optionId: outerBag._id });
    assert.equal(bagged.transaction.packing.baseOnly, false);
    assert.deepEqual(bagged.transaction.entries.filter(row => row.direction === 'OUT').map(row => String(row.itemId)),
      [String(blanket), String(alternate)]);
    // Repack using the old option revision to identify the discarded outer bag.
    const next = await saveDirect(box, outerBag);
    await receive(box, 'FINAL-BOX', 1);
    const boxed = await post({ ...oneRoll, packNo: 'BAG-TO-BOX', repack: true,
      sourceLotNo: 'PK-EXTRA-BAG', optionId: next._id, revision: next.revision });
    assert.equal(boxed.transaction.packing.baseOnly, false);
    assert.deepEqual(boxed.transaction.entries.filter(row => row.direction === 'OUT').map(row => String(row.itemId)),
      [String(blanket), String(box)]);
    const finalLot = await InventoryLot.findOne({companyId, lotNo: 'PK-BAG-TO-BOX'}).lean();
    assert.deepEqual(finalLot.packagingComponents.map(row => [String(row.itemId), row.quantity]),
      [[String(bag), 1], [String(box), 1]]);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
