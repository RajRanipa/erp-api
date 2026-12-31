import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import inventoryRoutes from '../routes/inventoryRoutes.js';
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
import ProductionOrder from '../models/ProductionOrder.js';
import SalesOrder from '../models/SalesOrder.js';
import { savePackingOption, approvedPackingKey } from '../services/itemPackingOptionService.js';
import { postApprovedPacking, postApprovedPackingBatch, postReceipt, postTransfer, postBlanketPacking } from '../services/inventoryService.js';
import {
  activateRecipe, advanceBoardLot, createProductionOrder, createRecipe, drawBoard, inspectBoardLot, listProductionOrders,
  packBoardLot, planBoardSalesLine, releaseProductionOrder, updateRecipe,
} from '../services/manufacturingService.js';
import { generateInventorySerial } from '../utils/serialNumber.js';
import { boardWorkDay, listBoardIngredients, recordBoardMix, voidBoardMix } from '../services/boardWorkService.js';
import OperationsAlert from '../models/OperationsAlert.js';

const packingBatchRoute = () => inventoryRoutes.stack.find(({ route }) =>
  route?.methods.post && route.path === '/packings/batch')?.route;

test('posting a packing batch requires inventory read and repack permissions', () => {
  const gate = packingBatchRoute()?.stack[0].handle;
  assert.ok(gate);
  const res = { status: code => ({ json: () => code }) };
  for (const permissions of [[], ['inventory:read'], ['inventory:repack'], ['inventory:adjust']]) {
    assert.equal(gate({ user: { permissions } }, res, () => 200), 403);
  }
  assert.equal(gate({ user: { permissions: ['inventory:read', 'inventory:repack'] } }, res, () => 200), 200);
});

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
    const packingComponents = [bag, box].map(itemId => ({ itemId, quantity: 1, stage: 'PACKING' }));
    for (const components of [
      [packingComponents[0]],
      [packingComponents[1]],
      [packingComponents[0], { ...packingComponents[1], stage: 'RELEASE' }],
    ]) {
      await assert.rejects(createRecipe(companyId, null, { outputItemId: board, components }),
        { code: 'BOARD_PACKING_MATERIAL_REQUIRED' });
    }
    const packingBomId = await createRecipe(companyId, null, {
      outputItemId: board,
      basisQuantity: 6,
      components: packingComponents,
    });
    await activateRecipe(companyId, packingBomId, null);
    await assert.rejects(createProductionOrder(companyId, null, {
      outputItemId: board, recipeId: packingBomId, plannedQuantity: 6,
      sourceWarehouseId: warehouseId, outputWarehouseId: warehouseId,
    }), { code: 'BOARD_SALES_ORDER_REQUIRED' });
    const sales = await SalesOrder.create({
      companyId, number: 'SO-BOARD-PACKING', customerId: new mongoose.Types.ObjectId(), customerName: 'Test customer',
      createdBy: new mongoose.Types.ObjectId(), lines: [{ itemId: board, quantity: 6, baseUom: 'nos', serialTracked: false }],
    });
    const { order: packingOrder } = await planBoardSalesLine(companyId, sales._id, null, {
      lineIndex: 0, recipeId: packingBomId, plannedQuantity: 6, idempotencyKey: 'pack-only-board-plan',
      sourceWarehouseId: warehouseId, outputWarehouseId: warehouseId,
    });
    const released = await releaseProductionOrder(companyId, packingOrder._id, null);
    assert.equal(released.status, 'RELEASED');
    assert.equal(released.materialIssueTransactionId, null);
    assert.equal(released.materialValue, 0);
    assert.ok(released.materials.every(line => line.stage === 'PACKING' && line.issuedQuantity === 0));
    assert.equal(await InventoryTransaction.countDocuments({ companyId, referenceId: String(packingOrder._id) }), 0);

    const draftId = await createRecipe(companyId, null, {
      ...rawOnlyBom, bomId: packingBomId, basisQuantity: 5,
      components: [{ ...packingComponents[0], quantity: 5 }, packingComponents[1], ...rawOnlyBom.components],
    });
    await assert.rejects(updateRecipe(companyId, draftId, null, rawOnlyBom), { code: 'BOARD_PACKING_MATERIAL_REQUIRED' });
    const boardBomId = await activateRecipe(companyId, draftId, null);
    assert.equal((await ManufacturingRecipe.findById(boardBomId)).status, 'ACTIVE');
    assert.equal((await ManufacturingRecipe.findById(packingBomId)).status, 'OBSOLETE');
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
    const mixSkus = await listBoardIngredients(companyId);
    assert.deepEqual(mixSkus.data.map(row => String(row._id)), [String(raw)]);
    const mix = { warehouseId, idempotencyKey: 'test-board-mix', materials: [{ itemId: raw, quantity: 2 }] };
    await ItemMaster.updateOne({ _id: board }, { $set: { 'capabilities.consumable': true } });
    for (const excluded of [bag, box, board]) {
      await assert.rejects(recordBoardMix(companyId, null, { ...mix, materials: [{ itemId: excluded, quantity: 1 }] }),
        { code: 'INVALID_BOARD_MIX_INGREDIENT' });
    }
    const mixed = await recordBoardMix(companyId, null, mix);
    assert.equal(String((await recordBoardMix(companyId, null, mix))._id), String(mixed._id));
    assert.deepEqual(mixed.entries.map(entry => [entry.direction, entry.quantity]), [['OUT', 2]]);
    // A historic manually-created order still progresses through later stages.
    const boardRecipe = await ManufacturingRecipe.findById(boardBomId).lean();
    const order = await ProductionOrder.create({ companyId, orderNo: 'MO-HISTORY', outputItemId: board,
      recipeId: boardBomId, recipeRevision: boardRecipe.revision, plannedQuantity: 5, outputUom: 'nos',
      sourceWarehouseId: warehouseId, outputWarehouseId: warehouseId,
      materials: boardRecipe.components.map(line => ({ ...line, plannedQuantity: line.quantity })),
      operations: boardRecipe.operations,
    });
    await releaseProductionOrder(companyId, order._id, null);
    const queue = stage => listProductionOrders(companyId, { outputFamilyCode: 'BOARD', boardStage: stage });
    assert.ok((await queue('draw')).some(row => row._id.equals(order._id)));
    const drawn = await drawBoard(companyId, order._id, null, { quantity: 5, lotNo: 'DRAW-BOARD' });
    const drawnId = drawn.outputLotIds[0]._id;
    await assert.rejects(inspectBoardLot(companyId, order._id, null, { lotId: drawnId, rejectedQuantity: 1 }),
      { code: 'INVALID_BOARD_STEP' });
    const drying = await advanceBoardLot(companyId, order._id, null, { lotId: drawnId, toProcessStatus: 'DRYING' });
    const dryingId = drying.outputLotIds[0]._id;
    const partialDry = await advanceBoardLot(companyId, order._id, null,
      { lotId: dryingId, toProcessStatus: 'DRIED_AWAITING_QC', quantity: 2, idempotencyKey: 'partial-dry' });
    assert.deepEqual(partialDry.outputLotIds.map(lot => [lot.processStatus, lot.onHandQuantity]),
      [['DRYING', 3], ['DRIED_AWAITING_QC', 2]]);
    assert.ok(!(await queue('draw')).some(row => row._id.equals(order._id)));
    assert.deepEqual((await queue('dry')).map(row => row._id), [order._id]);
    assert.deepEqual((await queue('edge')).map(row => row._id), [order._id]);
    assert.deepEqual(await queue('pack'), []);
    const partialEdge = await advanceBoardLot(companyId, order._id, null,
      { lotId: partialDry.outputLotIds[1]._id, toProcessStatus: 'EDGED' });
    assert.deepEqual((await queue('pack')).map(row => row._id), [order._id]);
    const partialReject = await inspectBoardLot(companyId, order._id, null,
      { lotId: partialEdge.outputLotIds[1]._id, rejectedQuantity: 1 });
    assert.equal(partialReject.rejectedQuantity, 1);
    await receive(bag, 'BOARD-BAG-STOCK', 10);
    await receive(box, 'BOARD-BOX-STOCK', 2);
    const firstPack = await packBoardLot(companyId, order._id, null, { lotId: partialEdge.outputLotIds[1]._id });
    assert.equal(firstPack.packedQuantity, 1);
    assert.equal(firstPack.status, 'IN_PROGRESS');
    const dried = await advanceBoardLot(companyId, order._id, null, { lotId: dryingId, toProcessStatus: 'DRIED_AWAITING_QC' });
    const edged = await advanceBoardLot(companyId, order._id, null, {
      lotId: dried.outputLotIds.find(lot => lot.processStatus === 'DRIED_AWAITING_QC')._id, toProcessStatus: 'EDGED',
    });
    const acceptedId = edged.outputLotIds.find(lot => lot.processStatus === 'EDGED')._id;
    const completed = await packBoardLot(companyId, order._id, null, { lotId: acceptedId });
    const repeated = await packBoardLot(companyId, order._id, null, { lotId: acceptedId });
    assert.equal(completed.status, 'COMPLETED');
    assert.deepEqual(repeated.outputLotIds.map(row => String(row._id)), completed.outputLotIds.map(row => String(row._id)));
    assert.equal(completed.packedQuantity, 4);
    const packedBoards = completed.outputLotIds.filter(lot => lot.processStatus === 'PACKED');
    assert.equal(packedBoards.reduce((total, lot) => total + lot.onHandQuantity, 0), 4);
    const day = await boardWorkDay(companyId);
    assert.deepEqual(day.totals, { mixes: 1, drawn: 5, dried: 5, edged: 5, packed: 4, rejected: 1 });
    assert.equal(day.ingredients[0].quantity, 2);
    const reversal = await voidBoardMix(companyId, null, mixed._id, { reason: 'Duplicate paper entry' });
    assert.equal(reversal.referenceType, 'BOARD_MIX_REVERSAL');
    assert.equal((await InventoryCostBalance.findOne({ companyId, itemId: raw })).quantity, 10);
    assert.equal((await boardWorkDay(companyId)).totals.mixes, 0);
    await assert.rejects(voidBoardMix(companyId, null, mixed._id, { reason: 'Already reversed' }),
      { code: 'BOARD_MIX_NOT_OPEN' });
    assert.deepEqual((await OperationsAlert.distinct('source', { companyId })).sort(),
      ['board_drawing', 'board_drawing_planned', 'board_drying', 'board_edging', 'board_mixing', 'board_packed', 'board_packing',
        'board_rejects', 'board_release']);
    const completionTxs = await InventoryTransaction.find({ companyId, referenceType: 'BOARD_PACKING' }).lean();
    assert.equal(completionTxs.length, 2);
    assert.deepEqual(completionTxs[0].entries.map(row => [String(row.itemId), row.direction]), [
      [String(board), 'OUT'], [String(bag), 'OUT'], [String(box), 'OUT'], [String(board), 'IN'],
    ]);
    const looseBoard = await InventoryLot.findById(await receive(board, 'BOARD-LOOSE', 5)).lean();
    const boardReq = { itemId: board, warehouseId, quantity: 3, packNo: 'T003', sourceLotNo: looseBoard.lotNo, optionId: boardOpt._id, revision: 1 };
    await assert.rejects(post(boardReq), { code: 'INSUFFICIENT_COST_BALANCE' });
    assert.equal((await InventoryLot.findOne({ companyId, lotNo: looseBoard.lotNo })).onHandQuantity, 5);
    await receive(boardBox, 'BOX-STOCK-2', 2);
    await receive(bag, 'LOOSE-BOARD-BAG-STOCK', 3);
    const boardPack = await post(boardReq);
    assert.equal(boardPack.transaction.entries.at(-1).quantity, 3);
    const boardPackingIssues = boardPack.transaction.entries.slice(1, -1);
    assert.deepEqual(new Map(boardPackingIssues.map(row => [String(row.itemId), row.quantity])),
      new Map([[String(bag), 3], [String(boardBox), 1]]));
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

    // Gateway-style base packing: one lot holds multiple individually bagged,
    // weighed rolls. Repacking it into one-roll boxes is one atomic submission.
    const receiveBaseRolls = async (lotNo, weights, packingKey = 'PACK-HISTORIC') => {
      const lotId = await receive(blanket, lotNo, weights.length, {
        catchQuantity: weights.reduce((sum, weight) => sum + weight, 0), processStatus: 'PACKED',
      });
      await InventoryLot.updateOne({ _id: lotId }, { $set: { packingKey, packingLabel: 'Plastic Bag',
        packagingComponents: [{ itemId: bag, quantity: 1, uom: 'nos' }] } });
      const serialNos = weights.map(() => generateInventorySerial());
      await InventorySerial.create(weights.map((catchQuantity, i) => ({
        companyId, itemId: blanket, warehouseId, lotId, serialNo: serialNos[i], catchQuantity, catchUom: 'kg', catchSource: 'PLC_PI',
      })));
      return { lotId, serialNos };
    };
    const weights = [13.75, 10.12, 14.8];
    const bulkSource = await receiveBaseRolls('BATCH-BASE', weights);
    const foreign = await receiveBaseRolls('BATCH-FOREIGN', [11.42], 'PACK-DISTINCT');
    const request = { itemId: blanket, warehouseId, packNo: 'bulk-order', optionId: next._id,
      quantity: weights.length, revision: next.revision, serialNos: bulkSource.serialNos };
    const batch = changes => postApprovedPackingBatch(companyId, null, { ...request, ...changes });
    const boxStock = async () => (await InventoryCostBalance.findOne({ companyId, itemId: box })).quantity;
    const rollLot = async () => InventoryLot.findById(bulkSource.lotId).lean();
    const physicalLots = () => InventoryLot.find({ companyId, lotNo: /^PK-BULK-ORDER/ }).sort({ lotNo: 1 }).lean();
    await receive(box, 'BULK-BOX-STOCK', 2);
    await assert.rejects(batch({ serialNos: [...bulkSource.serialNos.slice(0, 2), foreign.serialNos[0]] }), { code: 'PACK_MIXED_SOURCE' });
    await assert.rejects(batch({ revision: 1 }), { code: 'PACKING_OPTION_STALE' });
    await InventorySerial.updateOne({ companyId, serialNo: request.serialNos.at(-1) }, { $set: { state: 'RESERVED' } });
    await assert.rejects(batch(), { code: 'PACK_SERIAL_UNAVAILABLE' });
    await InventorySerial.updateOne({ companyId, serialNo: request.serialNos.at(-1) }, { $set: { state: 'AVAILABLE' } });
    await assert.rejects(batch(), { code: 'INSUFFICIENT_COST_BALANCE' });
    assert.equal((await rollLot()).onHandQuantity, 3);
    assert.equal((await rollLot()).onHandCatchQuantity, 38.67);
    assert.equal(await InventorySerial.countDocuments({ companyId, lotId: bulkSource.lotId }), 3);
    assert.equal((await physicalLots()).length, 0);
    assert.equal(await InventoryTransaction.countDocuments({ companyId, referenceId: /^BULK-ORDER/ }), 0);
    assert.equal(await boxStock(), 2);

    await receive(box, 'BULK-BOX-TOPUP', 1);
    const attempts = await Promise.all([batch(), batch()]);
    assert.equal(attempts.filter(row => !row.duplicate).length, 1);
    const expected = request.serialNos.map((serialNo, i) => ({
      packNo: `BULK-ORDER-0${i + 1}`, lotNo: `PK-BULK-ORDER-0${i + 1}`, quantity: 1, serialNos: [serialNo],
    }));
    for (const attempt of attempts) {
      assert.equal(attempt.quantity, 3);
      assert.deepEqual(attempt.packs, expected);
    }
    assert.equal(await boxStock(), 0);
    assert.equal((await rollLot()).onHandQuantity, 0);
    const lots = await physicalLots();
    assert.deepEqual(lots.map(row => [row.lotNo, row.onHandQuantity, row.onHandCatchQuantity]),
      expected.map((row, i) => [row.lotNo, 1, weights[i]]));
    for (const [i, lot] of lots.entries()) {
      assert.deepEqual(lot.packagingComponents.map(row => [String(row.itemId), row.quantity]),
        [[String(bag), 1], [String(box), 1]]);
      assert.equal((await InventorySerial.findOne({ companyId, lotId: lot._id })).serialNo, request.serialNos[i]);
    }
    await assert.rejects(batch({ serialNos: [...request.serialNos].reverse() }), { code: 'PACK_REFERENCE_IN_USE' });

    await receive(box, 'SHORT-BOX-STOCK', 2);
    const shortSource = await receiveBaseRolls('SHORT-BASE', [8.2, 7, 6]);
    const shortRequest = { ...request, packNo: 'SHORT-BATCH', optionId: opt._id, revision: opt.revision, serialNos: shortSource.serialNos };
    const handler = packingBatchRoute().stack.at(-1).handle;
    const submit = expectedStatus => handler({ body: shortRequest, user: { companyId } }, {
      status(code) { assert.equal(code, expectedStatus); return this; },
      json(response) { return response.data; },
    });
    const shortBatch = await submit(201);
    assert.deepEqual(shortBatch.packs.map(row => [row.packNo, row.quantity]), [['SHORT-BATCH-01', 2], ['SHORT-BATCH-02', 1]]);
    assert.deepEqual(await submit(200), { ...shortBatch, duplicate: true });
    assert.equal(await boxStock(), 0);
    await assert.rejects(batch({ packNo: 'SPLIT-OUTER', sourceLotNo: 'PK-SHORT-BATCH-01', repack: true,
      quantity: 2, serialNos: shortSource.serialNos.slice(0, 2) }), { code: 'PACK_CONTENTS_INCOMPLETE' });
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
