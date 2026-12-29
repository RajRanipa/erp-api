import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import BlanketQualityHold from '../models/BlanketQualityHold.js';
import BlanketStockAction from '../models/BlanketStockAction.js';
import { DispatchSerialClaim } from '../models/DispatchOrder.js';
import InventoryBalance from '../models/InventoryBalance.js';
import InventoryCostBalance from '../models/InventoryCostBalance.js';
import InventoryLot from '../models/InventoryLot.js';
import InventorySerial from '../models/InventorySerial.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemClass from '../models/ItemClass.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import OperationsAlert from '../models/OperationsAlert.js';
import Warehouse from '../models/Warehouse.js';
import {
  blanketActionPermissions, blanketQualityUnavailable, blanketSerialSelection,
  listBlanketQualityHolds, postBlanketStockAction, previewBlanketStock, resolveBlanketQualityHold,
} from '../services/blanketStockService.js';
import { postReceipt } from '../services/inventoryService.js';
import { canReceiveOperationsAlerts } from '../services/operationsAlertPermissions.js';
import { generateInventorySerial } from '../utils/serialNumber.js';
import { oneStockBatch, stockBatchKey, stockPackingIdentity } from '../utils/stockBatchIdentity.js';

test('Blanket review privileges are stricter than opening a hold', () => {
  const operator = { permissions: ['inventory:read', 'inventory:quality-hold'] };
  assert.deepEqual(blanketActionPermissions(operator), { reprint: true, hold: true, reject: false, repack: false });
  assert.deepEqual(blanketActionPermissions({ isOwner: true }), { reprint: true, hold: true, reject: true, repack: true });
  assert.equal(blanketActionPermissions({ permissions: ['inventory:quality-hold'] }).hold, false);
  assert.equal(canReceiveOperationsAlerts({ permissions: ['notifications:operations', ...operator.permissions] }, 'blanket_quality'), false);
  assert.equal(canReceiveOperationsAlerts({ permissions: ['notifications:operations', 'inventory:read', 'inventory:adjust'] }, 'blanket_quality'), true);
});

test('Blanket scan preview can identify invalid and duplicate input before stock action', () => {
  const serialNo = generateInventorySerial();
  assert.deepEqual(blanketSerialSelection([` ${serialNo} `, serialNo, 'wrong'], { preview: true }), [serialNo, 'wrong']);
  assert.throws(() => blanketSerialSelection([serialNo, serialNo]), { code: 'BLANKET_SERIAL_SELECTION_INVALID' });
  assert.throws(() => blanketSerialSelection([serialNo, 'wrong']), { code: 'BLANKET_SERIAL_SELECTION_INVALID' });
  assert.throws(() => blanketSerialSelection(Array(31).fill(serialNo), { preview: true }), { code: 'BLANKET_SERIAL_SELECTION_INVALID' });
});

test('batch identity uses SKU and source packing, not the physical lot or label alone', () => {
  const first = { _id: 'box-1', packingKey: 'OPT-000000000000000000000001-1', packingLabel: 'Plain box' };
  const second = { ...first, _id: 'box-2', packingLabel: 'Corrugated plain box' };
  const nextRevision = { ...first, packingKey: 'OPT-000000000000000000000001-2' };
  const [key, same, differentSku, differentPacking] = [
    stockBatchKey('sku-1', first), stockBatchKey('sku-1', second),
    stockBatchKey('sku-2', first), stockBatchKey('sku-1', nextRevision),
  ];
  assert.equal(key, same);
  assert.notEqual(key, differentSku);
  assert.notEqual(key, differentPacking);
  assert.equal(oneStockBatch([key, same]), true);
  assert.equal(oneStockBatch([key, differentSku]), false);
  assert.equal(oneStockBatch([key, differentPacking]), false);
  assert.equal(oneStockBatch([null, null]), false);
  assert.equal(stockPackingIdentity({ processStatus: 'PACKED' }), null);
  assert.equal(stockPackingIdentity({ processStatus: 'AVAILABLE' }), 'UNPACKED');
  const legacy = { packingLabel: 'Plastic bag', packagingComponents: [{ itemId: 'bag1', quantity: 1, uom: 'nos' }] };
  assert.equal(stockPackingIdentity(legacy), stockPackingIdentity({ ...legacy, packingLabel: ' PLASTIC  BAG ' }));
  assert.notEqual(stockPackingIdentity(legacy), stockPackingIdentity({ ...legacy,
    packagingComponents: [{ itemId: 'bag2', quantity: 1, uom: 'nos' }] }));
});

test('Blanket quality rejects associated shared lots and blocks post-dispatch actions', () => {
  const serial = { _id: 'one', warehouseId: 'warehouse', state: 'AVAILABLE', qualityStatus: 'ACCEPTED', baseQuantity: 1, catchQuantity: 10.2, catchUom: 'kg' };
  const lot = { warehouseId: 'warehouse', status: 'OPEN', processStatus: 'AVAILABLE', qualityStatus: 'AVAILABLE',
    originalQuantity: 1, onHandQuantity: 1, onHandCatchQuantity: 10.2, catchUom: 'kg' };
  const row = { serial, lot, liveSerials: [serial], item: { status: 'active' }, warehouse: { status: 'active' } };
  assert.equal(blanketQualityUnavailable(row), null);
  assert.match(blanketQualityUnavailable({ ...row, lot: { ...lot, onHandQuantity: 2 } }), /shares a stock lot/);
  assert.match(blanketQualityUnavailable({ ...row, dispatched: true }), /dispatch/);
  assert.match(blanketQualityUnavailable({ ...row, serial: { ...serial, catchQuantity: 9.1 } }), /weight/);
});

test('Blanket actions are atomic, maintain stock balances, audit labels and keep hold review permission-scoped', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 30000,
}, async () => {
  const companyId = new mongoose.Types.ObjectId();
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_blanket_actions_${companyId}?replicaSet=orient_dispatch_test`,
    { serverSelectionTimeoutMS: 5000 });
  const insert = async (model, data) => (await model.collection.insertOne({ companyId, ...data })).insertedId;
  try {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const itemClassId = await insert(ItemClass, { code: 'FINISHED_GOOD' });
    const familyId = await insert(ItemFamily, { code: 'BLANKET', itemClassId });
    const itemId = await insert(ItemMaster, { sku: 'FGBL', name: 'Blanket', itemClassId, familyId,
      status: 'active', baseUom: 'roll', catchMode: 'MEASURED', catchUom: 'kg',
      capabilities: { inventory: true }, trackingPolicy: { serialTracked: true } });
    const warehouseId = await insert(Warehouse, { name: 'Stock', code: 'FG', status: 'active' });
    const shipOrderId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const operator = { companyId, actorId, permissions: ['inventory:read', 'inventory:quality-hold'] };
    const supervisor = { companyId, actorId: new mongoose.Types.ObjectId(), permissions: ['inventory:read', 'inventory:adjust', 'inventory:repack'] };
    const hold = (serialNos, idempotencyKey = 'hold-1') => postBlanketStockAction(operator, { action: 'hold', serialNos, reason: 'Inspect thickness', idempotencyKey });
    const createRolls = async (lotNo, weights, extra = {}) => {
      const qty = weights.length;
      const { transaction } = await postReceipt(companyId, null, {
        lotNo, itemId, warehouseId, quantity: qty, catchQuantity: weights.reduce((a, b) => a + b),
        unitCost: 75, idempotencyKey: lotNo, ...extra,
      });
      const lotId = transaction.entries[0].lotId;
      const inserted = await InventorySerial.insertMany(weights.map(weight => ({
        companyId, itemId, warehouseId, lotId, serialNo: generateInventorySerial(), catchQuantity: weight, catchUom: 'kg',
      })));
      return [lotId, ...inserted];
    };
    const [firstLot, a] = await createRolls('ROLL-A', [10.2]);
    const [secondLot, b] = await createRolls('ROLL-B', [11.5]);
    const [reservedLot, reserved] = await createRolls('ROLL-C', [9.8]);
    await DispatchSerialClaim.collection.insertOne({ _id: reserved._id, companyId, orderId: shipOrderId });
    const [packedLot, packedA, packedB] = await createRolls('PK-LEGACY', [10, 12.5], { processStatus: 'PACKED' });
    await InventoryLot.updateOne({ _id: packedLot }, { $set: { packingLabel: 'Carton' } });
    const { rows } = await previewBlanketStock(operator, { serialNos: [a.serialNo, packedA.serialNo, reserved.serialNo, 'wrong'] });
    assert.equal(rows[0].actions.hold, null);
    assert.match(rows[0].actions.reject, /permission/);
    assert.equal(rows[0].label.serialNo, a.serialNo);
    assert.equal(rows[1].lot.isOuterPack, true);
    assert.deepEqual(rows[1].lot.serialNos, [packedA.serialNo, packedB.serialNo].sort());
    assert.match(rows[1].error, /same SKU and source packing/);
    assert.notEqual(rows[1].batchKey, rows[0].batchKey);
    assert.equal(rows[2].batchKey, rows[0].batchKey);
    const singlePacked = await previewBlanketStock(operator, { serialNos: [packedA.serialNo] });
    assert.match(singlePacked.rows[0].actions.hold, /shares a stock lot/);
    assert.match(rows[2].actions.hold, /dispatch/);
    assert.match(rows[3].error, /not a valid/);
    await assert.rejects(postBlanketStockAction(operator, {
      action: 'reprint', serialNos: [a.serialNo, packedA.serialNo], idempotencyKey: 'mixed-reprint',
    }), { code: 'BLANKET_STOCK_MIXED_BATCH' });
    await InventoryLot.updateOne({ _id: secondLot }, { $set: { packingKey: 'PACK-OTHER', packingLabel: 'Bag' } });
    await assert.rejects(hold([a.serialNo, b.serialNo], 'mixed-hold'), { code: 'BLANKET_STOCK_MIXED_BATCH' });
    await InventoryLot.updateOne({ _id: secondLot }, { $set: { packingKey: null, packingLabel: null } });
    const foreign = await previewBlanketStock({ ...operator, companyId: new mongoose.Types.ObjectId() }, { serialNos: [a.serialNo] });
    assert.match(foreign.rows[0].error, /not found/);
    await assert.rejects(hold([a.serialNo, reserved.serialNo], 'bad'), { code: 'BLANKET_ROLL_UNAVAILABLE' });
    assert.equal(await BlanketStockAction.countDocuments({ companyId }), 0);
    assert.equal((await InventoryLot.findById(firstLot)).qualityStatus, 'AVAILABLE');
    const labels = { action: 'reprint', serialNos: [a.serialNo], idempotencyKey: 'label-1' };
    assert.equal((await postBlanketStockAction(operator, labels)).count, 1);
    assert.equal((await postBlanketStockAction(operator, labels)).duplicate, true);
    assert.equal(await InventoryTransaction.countDocuments({ companyId, type: 'QUALITY_CHANGE' }), 0);
    const posted = await hold([a.serialNo, b.serialNo]);
    assert.equal(posted.count, 2);
    assert.deepEqual((await hold([b.serialNo, a.serialNo])).duplicate, true);
    await assert.rejects(hold([a.serialNo]), { code: 'BLANKET_ACTION_REFERENCE_CONFLICT' });
    await assert.rejects(listBlanketQualityHolds(operator), { code: 'BLANKET_STOCK_FORBIDDEN' });
    assert.equal(await BlanketQualityHold.countDocuments({ companyId, status: 'OPEN' }), 2);
    assert.equal(await OperationsAlert.countDocuments({ companyId, source: 'blanket_quality' }), 2);
    assert.equal(await InventorySerial.countDocuments({ companyId, qualityStatus: 'HOLD' }), 2);
    assert.equal((await InventoryBalance.findOne({ companyId, lotId: firstLot, qualityStatus: 'AVAILABLE' })).available, 0);
    const heldBalance = await InventoryBalance.findOne({ companyId, lotId: firstLot, qualityStatus: 'HOLD' });
    assert.deepEqual([heldBalance.available, heldBalance.onHand, heldBalance.catchOnHand], [0, 1, 10.2]);
    const review = await listBlanketQualityHolds(supervisor);
    assert.equal(review.total, 2);
    const first = review.rows.find(row => row.serialNo === a.serialNo);
    const second = review.rows.find(row => row.serialNo === b.serialNo);
    const release = { decision: 'release', reason: 'Matches limits.' };
    await assert.rejects(resolveBlanketQualityHold(operator, first._id, release), { code: 'BLANKET_STOCK_FORBIDDEN' });
    await assert.rejects(resolveBlanketQualityHold({ ...supervisor, companyId: new mongoose.Types.ObjectId() }, first._id, release), { code: 'BLANKET_HOLD_NOT_FOUND' });
    assert.equal((await resolveBlanketQualityHold(supervisor, first._id, release)).status, 'RELEASED');
    assert.equal((await resolveBlanketQualityHold(supervisor, first._id, release)).duplicate, true);
    assert.equal((await resolveBlanketQualityHold(supervisor, second._id, { decision: 'reject', reason: 'Undersize.' })).status, 'REJECTED');
    assert.equal((await listBlanketQualityHolds(supervisor)).total, 0);
    assert.equal((await InventoryLot.findById(secondLot)).processStatus, 'REJECTED');
    assert.equal((await InventoryLot.findById(reservedLot)).qualityStatus, 'AVAILABLE');
    assert.equal((await InventorySerial.findById(a._id)).qualityStatus, 'ACCEPTED');
    assert.equal((await InventorySerial.findById(b._id)).qualityStatus, 'REJECTED');
    assert.equal((await InventoryCostBalance.findOne({ companyId, itemId })).quantity, 5);
    assert.equal(await InventoryTransaction.countDocuments({ companyId, type: 'QUALITY_CHANGE' }), 3);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
