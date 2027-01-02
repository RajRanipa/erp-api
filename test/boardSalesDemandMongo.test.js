import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import InventoryBalance from '../models/InventoryBalance.js';
import InventoryLot from '../models/InventoryLot.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import ManufacturingRecipe from '../models/ManufacturingRecipe.js';
import OperationsAlert from '../models/OperationsAlert.js';
import ProductionOrder from '../models/ProductionOrder.js';
import SalesOrder from '../models/SalesOrder.js';
import Warehouse from '../models/Warehouse.js';
import { cancelSalesOrder, createSalesOrder } from '../services/salesOrderService.js';
import { assessSalesFulfillment } from '../services/salesFulfillmentService.js';
import { createProductionOrder, listBoardSalesDemand, planBoardSalesLine, releaseProductionOrder, updateBoardDraft } from '../services/manufacturingService.js';

test('Board sales demand is scoped, uses current uncovered quantity, and drafts production explicitly', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
  timeout: 30000,
}, async () => {
  const objectId = () => new mongoose.Types.ObjectId();
  const companyId = objectId();
  const otherCompany = objectId();
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_board_sales_${companyId}?replicaSet=orient_dispatch_test`,
    { serverSelectionTimeoutMS: 5000 });
  const insert = async (model, row) => (await model.collection.insertOne({ companyId, ...row })).insertedId;
  try {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const warehouse = await insert(Warehouse, { code: 'MAIN', status: 'active' });
    const foreignWarehouse = await insert(Warehouse, { companyId: otherCompany, code: 'MAIN', status: 'active' });
    const boardFamily = await insert(ItemFamily, { code: 'BOARD' });
    const moduleFamily = await insert(ItemFamily, { code: 'MODULE' });
    const item = async (familyId, sku) => insert(ItemMaster, {
      familyId, name: sku, sku, attributeFingerprint: sku, baseUom: 'nos', status: 'active', capabilities: { manufacturable: true },
    });
    const board = await item(boardFamily, 'BOARD-1');
    const readyBoard = await item(boardFamily, 'BOARD-2');
    const module = await item(moduleFamily, 'MODULE-1');
    const recipe = async outputItemId => (await ManufacturingRecipe.create({
      companyId, outputItemId, outputUom: 'nos', status: 'ACTIVE',
      components: [{ itemId: objectId(), quantity: 1, uom: 'nos', stage: 'PACKING' }],
    }))._id;
    const boardBom = await recipe(board);
    const readyBoardBom = await recipe(readyBoard);
    const moduleBom = await recipe(module);
    const line = (itemId, quantity, extras = {}) => ({ itemId, baseUom: 'nos', quantity, serialTracked: false, ...extras });
    const userId = objectId();
    const sale = (number, lines, extras = {}) => SalesOrder.create({
      companyId, number, lines, createdBy: userId, customerId: objectId(), customerName: 'Private customer',
      notes: 'Office notes', vehicleNo: 'PRIVATE-VEHICLE', requestedDispatchDate: '2026-12-30', ...extras,
    });
    const mixed = await sale('SO-MIXED', [line(module, 50), line(board, 10, { name: 'Board', packingLabel: 'Corrugated box' }), line(readyBoard, 2)]);
    const another = await sale('SO-SECOND', [line(board, 16)]);
    const moduleSale = await sale('SO-MODULE', [line(module, 1)]);
    await sale('SO-CANCELLED', [line(board, 1)], { cancelledAt: new Date() });
    await sale('SO-ASSIGNED', [line(board, 1)], { dispatchOrderId: objectId() });
    await sale('SO-FOREIGN', [line(board, 1)], { companyId: otherCompany });

    for (const [itemId, quantity] of [[board, 3], [readyBoard, 2]]) {
      const lotId = await insert(InventoryLot, { itemId, warehouseId: warehouse, lotNo: String(itemId),
        onHandQuantity: quantity, status: 'OPEN', qualityStatus: 'AVAILABLE', processStatus: 'PACKED' });
      await insert(InventoryBalance, { itemId, warehouseId: warehouse, lotId, baseUom: 'nos',
        onHand: quantity, available: quantity, qualityStatus: 'AVAILABLE', processStatus: 'PACKED' });
    }
    await ProductionOrder.create({ companyId, orderNo: 'MO-HISTORIC', outputItemId: board,
      recipeId: boardBom, recipeRevision: 1, outputUom: 'nos', plannedQuantity: 2,
      sourceWarehouseId: warehouse, outputWarehouseId: warehouse });
    const demand = async order => (await listBoardSalesDemand(companyId)).orders.find(row => String(row._id) === String(order._id));
    const page = await listBoardSalesDemand(companyId);
    assert.deepEqual(page.orders.map(row => row.number).sort(), ['SO-MIXED', 'SO-SECOND']);
    assert.equal(page.nextCursor, null);
    const mixedDemand = await demand(mixed);
    for (const key of ['customerId', 'customerName', 'notes', 'vehicleNo']) assert.equal(key in mixedDemand, false);
    assert.deepEqual(mixedDemand.lines.map(row => [row.lineIndex, row.quantity, row.suggestedQuantity, row.canPlan]),
      [[1, 10, 5, true], [2, 2, 0, false]]);
    assert.equal(mixedDemand.lines[0].packingLabel, 'Corrugated box');
    assert.equal(mixedDemand.lines[1].fulfillmentStatus, 'AVAILABLE');
    assert.deepEqual(await listBoardSalesDemand(otherCompany), { orders: [], nextCursor: null });

    const production = { recipeId: boardBom, sourceWarehouseId: warehouse, outputWarehouseId: warehouse, plannedQuantity: 2 };
    await assert.rejects(createProductionOrder(companyId, userId, { ...production,
      outputItemId: board, sourceSalesOrderId: mixed._id }), { code: 'BOARD_SALES_ORDER_REQUIRED' });
    const manualModule = await createProductionOrder(companyId, userId, { ...production,
      outputItemId: module, recipeId: moduleBom, sourceSalesOrderId: mixed._id });
    assert.equal(manualModule.status, 'DRAFT');
    assert.equal(manualModule.sourceSalesOrderId, undefined);

    const firstInput = { ...production, lineIndex: 1, idempotencyKey: 'plan-1', plannedQuantity: 4 };
    const plan = (input, order = mixed) => planBoardSalesLine(companyId, order._id, userId, input);
    await assert.rejects(plan({ ...firstInput, idempotencyKey: undefined }), { code: 'INVALID_IDEMPOTENCY_KEY' });
    await assert.rejects(plan(firstInput, moduleSale), { code: 'BOARD_SALES_LINE_CLOSED' });
    await assert.rejects(plan({ ...firstInput, lineIndex: 0 }), { code: 'NOT_A_BOARD_SALES_LINE' });
    await assert.rejects(plan({ ...firstInput, lineIndex: 2, recipeId: boardBom }), { code: 'ACTIVE_RECIPE_NOT_FOUND' });
    await assert.rejects(plan({ ...firstInput, plannedQuantity: 1.5 }), { code: 'WHOLE_UNIT_QUANTITY_REQUIRED' });
    await assert.rejects(plan({ ...firstInput, recipeId: moduleBom }), { code: 'ACTIVE_RECIPE_NOT_FOUND' });
    await assert.rejects(plan({ ...firstInput, outputWarehouseId: foreignWarehouse }), { code: 'INVALID_PRODUCTION_WAREHOUSE' });
    await assert.rejects(planBoardSalesLine(otherCompany, mixed._id, userId, firstInput), { code: 'BOARD_SALES_LINE_CLOSED' });

    const racing = await Promise.all([plan(firstInput), plan(firstInput)]);
    assert.equal(racing.filter(row => row.duplicate).length, 1);
    const first = racing[0].order;
    assert.equal(String(first._id), String(racing[1].order._id));
    assert.equal(first.status, 'DRAFT');
    assert.equal(first.plannedQuantity, 4);
    assert.equal(first.sourceSalesOrderNumber, 'SO-MIXED');
    assert.equal(String(first.sourceSalesOrderId), String(mixed._id));
    assert.equal(first.sourceSalesOrderLineIndex, 1);
    assert.equal(first.sourceSalesPlanKey, undefined);
    const draftAlerts = await OperationsAlert.find({
      companyId, source: { $in: ['board_drawing_planned', 'board_drawing', 'board_release'] },
    }).lean();
    assert.deepEqual(draftAlerts.map(alert => [alert.source, alert.channel]).sort(), [
      ['board_drawing_planned', 'email'], ['board_drawing_planned', 'push'],
      ['board_release', 'email'], ['board_release', 'push'],
    ]);
    assert.ok(draftAlerts.filter(alert => alert.source === 'board_drawing_planned').every(
      alert => alert.body.includes(first.orderNo) && alert.body.includes('4 boards') && alert.body.includes('Priority: Normal')));
    assert.equal(await InventoryTransaction.countDocuments({ companyId }), 0);
    assert.equal((await demand(mixed)).lines[0].canPlan, false);
    assert.equal((await demand(another)).lines[0].suggestedQuantity, 11);
    await assert.rejects(plan({ ...firstInput, plannedQuantity: 2 }), { code: 'BOARD_PLAN_KEY_CONFLICT' });
    await assert.rejects(plan({ ...firstInput, idempotencyKey: 'active-overlap' }), { code: 'BOARD_ALREADY_PLANNED' });

    // Completed work that produced no sellable stock leaves a real shortage.
    // A new key can plan it without accidentally replaying the old plan.
    await ProductionOrder.updateOne({ _id: first._id }, { $set: { status: 'COMPLETED', rejectedQuantity: 4 } });
    assert.equal((await demand(mixed)).lines[0].canPlan, true);
    assert.equal((await plan(firstInput)).duplicate, true);
    const { order: followup } = await plan({ ...firstInput, recipeId: undefined, priority: 1,
      idempotencyKey: 'followup', plannedQuantity: 12 });
    assert.equal(followup.plannedQuantity, 12);
    assert.equal(followup.actualOutputQuantity, 0);
    assert.equal((await SalesOrder.findById(mixed._id)).lines[1].quantity, 10);
    assert.equal(followup.recipeId, undefined);
    assert.equal(followup.priority, 1);
    assert.notEqual(String(followup._id), String(first._id));
    assert.equal(String((await demand(mixed)).lines[0].productionOrder._id), String(followup._id));
    const assessments = await assessSalesFulfillment(companyId, [
      mixed.toObject(),
      { lines: [line(board, 10)] }, // submitting a new sale must not claim another sale's production
      { _id: objectId(), lines: [line(board, 5)] }, // available stock and the historic unlinked plan still count
    ]);
    assert.equal(assessments[0].lineStatuses[1], 'IN_PRODUCTION_QUEUE');
    assert.equal(assessments[1].status, 'NEEDS_PRODUCTION_PLANNING');
    assert.equal(assessments[2].status, 'IN_PRODUCTION_QUEUE');
    const [assigned] = await assessSalesFulfillment(companyId, [{ ...mixed.toObject(), dispatchOrderId: objectId() }]);
    assert.equal(assigned.lineStatuses[1], 'NEEDS_PRODUCTION_PLANNING');
    await cancelSalesOrder({ companyId, userId }, String(mixed._id));
    assert.equal(await demand(mixed), undefined);
    await assert.rejects(releaseProductionOrder(companyId, followup._id, userId), { code: 'BOARD_SALES_LINE_CLOSED' });
    assert.equal(await InventoryTransaction.countDocuments({ companyId }), 0);

    const draftToCancel = await plan({ ...firstInput, lineIndex: 0, idempotencyKey: 'cancel-plan', plannedQuantity: 9 }, another);
    const edited = await updateBoardDraft(companyId, draftToCancel.order._id, userId, { plannedQuantity: 18, priority: 1 });
    assert.equal(edited.plannedQuantity, 18);
    assert.equal(edited.priority, 1);
    const cancelled = await updateBoardDraft(companyId, edited._id, userId, {}, { cancel: true });
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal((await demand(another)).lines[0].canPlan, true);

    await assert.rejects(listBoardSalesDemand(companyId, { cursor: 'bad' }), { code: 'INVALID_BOARD_SALES_CURSOR' });
    await SalesOrder.create(Array.from({ length: 40 }, (_, index) => ({
      companyId, number: `SO-PAGE-${index}`, customerId: objectId(), customerName: 'Private', createdBy: userId,
      lines: [line(board, 10)],
    })));
    const firstPage = await listBoardSalesDemand(companyId);
    assert.equal(firstPage.orders.length, 40);
    const secondPage = await listBoardSalesDemand(companyId, { cursor: firstPage.nextCursor });
    assert.equal(secondPage.orders.length, 1);
    assert.equal(secondPage.nextCursor, null);
    assert.ok(firstPage.orders.every(row => String(row._id) !== String(secondPage.orders[0]._id)));
    const split = await sale('SO-SPLIT', [line(board, 300, { dispatchedQuantity: 180 }),
      line(readyBoard, 3, { assignedQuantity: 3 })], { dispatchOrderId: objectId(), hasAssignableQuantity: true });
    const afterFirstTruck = (await demand(split)).lines;
    assert.equal(afterFirstTruck.length, 1);
    assert.equal(afterFirstTruck[0].quantity, 120);
    assert.ok(afterFirstTruck[0].suggestedQuantity <= 120);
    await assert.rejects(plan({ ...firstInput, lineIndex: 1, idempotencyKey: 'closed-sibling' }, split),
      { code: 'BOARD_SALES_LINE_CLOSED' });
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

test('saving a sales order alerts Board managers once, including when all Board stock is available', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
  timeout: 30000,
}, async () => {
  const objectId = () => new mongoose.Types.ObjectId();
  const companyId = objectId();
  const actor = { companyId, userId: objectId() };
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_board_sales_alert_${companyId}?replicaSet=orient_dispatch_test`,
    { serverSelectionTimeoutMS: 5000 });
  try {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const insert = async (model, row) => (await model.collection.insertOne({ companyId, ...row })).insertedId;
    const item = async (family, sku) => {
      const familyId = await insert(ItemFamily, { code: family });
      return insert(ItemMaster, { familyId, name: sku, sku, attributeFingerprint: sku, baseUom: 'nos', status: 'active',
        capabilities: { sellable: true, inventory: true } });
    };
    const board = await item('BOARD', 'BOARD-1');
    const module = await item('MODULE', 'MODULE-1');
    const warehouseId = await insert(Warehouse, { code: 'MAIN', status: 'active' });
    const lotId = await insert(InventoryLot, { itemId: board, warehouseId, lotNo: 'IN-STOCK',
      onHandQuantity: 3, status: 'OPEN', qualityStatus: 'AVAILABLE', processStatus: 'PACKED' });
    await insert(InventoryBalance, { itemId: board, warehouseId, lotId, baseUom: 'nos',
      onHand: 3, available: 3, qualityStatus: 'AVAILABLE', processStatus: 'PACKED' });
    const line = (itemId, quantity) => ({ itemId: String(itemId), quantity });
    const orderInput = (suffix, lines) => ({ clientId: String(objectId()), newCustomerName: `Private customer ${suffix}`, lines });
    const ready = orderInput('A', [line(board, 3), line(module, 10)]);
    const available = await createSalesOrder(actor, ready);
    assert.equal(available.lines[0].fulfillmentStatusAtSubmission, 'AVAILABLE');
    assert.equal(String((await createSalesOrder(actor, ready))._id), String(available._id));
    const short = await createSalesOrder(actor, orderInput('B', [line(board, 2)]));
    assert.equal(short.lines[0].fulfillmentStatusAtSubmission, 'NEEDS_PRODUCTION_PLANNING');
    await createSalesOrder(actor, orderInput('C', [line(module, 1)]));
    const alerts = await OperationsAlert.find({ companyId, source: 'board_orders' }).lean();
    assert.equal(alerts.length, 4);
    for (const [order, message] of [[available, '3 boards. Board stock is available.'],
      [short, '2 boards. Check Board Orders for fulfillment and planning.']]) {
      const matching = alerts.filter(alert => alert.body === `${order.number} · ${message}`);
      assert.deepEqual(matching.map(alert => alert.channel).sort(), ['email', 'push']);
      assert.ok(matching.every(alert => alert.title === 'New Board sales order'));
    }
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
