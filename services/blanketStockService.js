import crypto from 'node:crypto';
import mongoose from 'mongoose';
import BlanketStockAction from '../models/BlanketStockAction.js';
import BlanketQualityHold from '../models/BlanketQualityHold.js';
import Campaign from '../models/Campaign.js';
import Company from '../models/Company.js';
import DispatchOrder, { DispatchSerialClaim } from '../models/DispatchOrder.js';
import InventoryLot from '../models/InventoryLot.js';
import InventorySerial from '../models/InventorySerial.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import ItemPackingOption from '../models/ItemPackingOption.js';
import Warehouse from '../models/Warehouse.js';
import { AppError } from '../utils/errorHandler.js';
import { isValidInventorySerial } from '../utils/serialNumber.js';
import { oneStockBatch, stockBatchKey } from '../utils/stockBatchIdentity.js';
import { permissionImplies } from './accessControlService.js';
import { postBlanketSerialQualityInSession, runTransaction, serialTrace } from './inventoryService.js';
import { approvedPackingKey } from './itemPackingOptionService.js';
import { queueOperationsAlert } from './operationsAlertService.js';

const MAX_BATCH = 30;
const LOT_PACK_CODE = /^OPT-([A-F0-9]{24})-\d+$/;
const ACTIVE_SERIAL = ['AVAILABLE', 'RESERVED'];
const actions = ['reprint', 'hold', 'reject', 'repack'];
const fail = (message, statusCode = 400, code = 'BLANKET_STOCK_ERROR', details) =>
  new AppError(message, { statusCode, code, details });
const key = value => String(value ?? '');
const byId = rows => new Map(rows.map(row => [key(row._id), row]));
const hash = input => crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
const mixedBatchMessage = 'Scan rolls with the same SKU and source packing as the first roll.';

export function blanketActionPermissions(actor) {
  const can = permission => actor?.isOwner === true || permissionImplies(actor?.permissions, permission);
  const read = can('inventory:read');
  return {
    hold: read && (can('inventory:quality-hold') || can('inventory:adjust')),
    reject: read && can('inventory:adjust'),
    repack: read && can('inventory:repack'),
    reprint: read,
  };
}

export function blanketSerialSelection(serialNos, { preview = false } = {}) {
  if (!Array.isArray(serialNos) || !serialNos.length || serialNos.length > MAX_BATCH
    || serialNos.some(value => typeof value !== 'string' || !value.trim() || value.length > 120)) {
    throw fail(`Provide 1 to ${MAX_BATCH} scanned roll numbers`, 400, 'BLANKET_SERIAL_SELECTION_INVALID');
  }
  const serials = [...new Set(serialNos.map(serial => serial.trim()))];
  if (!preview && (serials.length !== serialNos.length || !serials.every(isValidInventorySerial))) {
    throw fail('Scan distinct, valid roll numbers before posting', 400, 'BLANKET_SERIAL_SELECTION_INVALID');
  }
  return serials;
}

// Whole outer packs are handled by Approved Packing. Do not silently apply a
// quality result to every roll in a shared lot or count unavailable stock.
export function blanketQualityUnavailable({ serial, lot, item, warehouse, liveSerials = [], dispatched, target }) {
  if (!serial || !item || !lot || !warehouse || item.status !== 'active' || warehouse.status !== 'active'
    || lot.status !== 'OPEN' || key(serial.warehouseId) !== key(lot.warehouseId)
    || !['AVAILABLE', 'PACKED'].includes(lot.processStatus)) return 'The roll is not in an eligible open stock lot.';
  if (dispatched || serial.state === 'RESERVED' || Number(lot.reservedQuantity || 0) > 0) {
    return 'Remove this roll from dispatch or its reservation first.';
  }
  if (serial.state !== 'AVAILABLE' || (target === 'resolution'
    ? serial.qualityStatus !== 'HOLD' || lot.qualityStatus !== 'HOLD'
    : serial.qualityStatus !== 'ACCEPTED' || lot.qualityStatus !== 'AVAILABLE')) {
    return target === 'resolution' ? 'This serial is no longer on an active quality hold.'
      : 'Only an available, accepted roll can be changed.';
  }
  if (lot.originalQuantity !== 1 || lot.onHandQuantity !== 1 || serial.baseQuantity !== 1
    || liveSerials.length !== 1 || key(liveSerials[0]._id) !== key(serial._id)) {
    return 'This roll shares a stock lot or box. Inventory control must separate it before changing quality.';
  }
  if ((lot.onHandCatchQuantity !== null || serial.catchQuantity !== null)
    && (lot.onHandCatchQuantity !== serial.catchQuantity || lot.catchUom !== serial.catchUom)) {
    return 'The serial weight does not match its linked stock lot. Reconcile stock first.';
  }
  return null;
}

// Transaction requests read serials and lots as documents so saves use their
// optimistic versions; dispatch scans update that same serial version.
async function loadRows(companyId, serialNos, session = null) {
  const valid = serialNos.filter(isValidInventorySerial);
  const query = InventorySerial.find({ companyId, serialNo: { $in: valid } }).session(session);
  const serials = await (session ? query : query.lean());
  const lotsQuery = InventoryLot.find({ companyId, _id: { $in: serials.map(row => row.lotId) } }).session(session);
  const lots = byId(await (session ? lotsQuery : lotsQuery.lean()));
  const items = byId(await ItemMaster.find({ companyId, _id: { $in: serials.map(row => row.itemId) } })
    .select('sku name attributes familyId status baseUom').session(session).lean());
  const familyIds = new Set((await ItemFamily.find({ companyId, code: 'BLANKET' }).select('_id')
    .session(session).lean()).map(row => key(row._id)));
  const warehouses = byId(await Warehouse.find({ companyId, _id: { $in: serials.map(row => row.warehouseId) } })
    .select('name code status').session(session).lean());
  const lotIds = [...lots.values()].map(row => row._id);
  // The current contents are necessary both for isolated quality changes and
  // for previewing a whole-box replacement. Legacy lots may contain many rolls.
  const liveByLot = byId(await InventorySerial.aggregate([
    { $match: { companyId: new mongoose.Types.ObjectId(companyId), lotId: { $in: lotIds }, state: { $in: ACTIVE_SERIAL } } },
    { $sort: { serialNo: 1 } },
    { $group: { _id: '$lotId', count: { $sum: 1 },
      serials: { $firstN: { n: MAX_BATCH, input: { _id: '$_id', serialNo: '$serialNo' } } } } },
  ]).session(session));
  const serialIds = serials.map(row => row._id);
  const assigned = await DispatchOrder.find({ companyId, status: 'ASSIGNED', 'scans.serialId': { $in: serialIds } })
    .select('scans.serialId').session(session).lean();
  const claims = await DispatchSerialClaim.find({ companyId, _id: { $in: serialIds } }).select('_id').session(session).lean();
  const dispatched = new Set([...claims.map(row => key(row._id)), ...assigned.flatMap(order =>
    order.scans.map(scan => key(scan.serialId)))]);
  return new Map(serials.flatMap(serial => {
    const item = items.get(key(serial.itemId));
    if (!familyIds.has(key(item?.familyId))) return [];
    const candidate = lots.get(key(serial.lotId));
    const lot = key(candidate?.itemId) === key(serial.itemId) ? candidate : null;
    const live = lot ? liveByLot.get(key(lot._id)) : null;
    return [[serial.serialNo, { serial, item, lot, batchKey: stockBatchKey(item._id, lot), warehouse: warehouses.get(key(serial.warehouseId)),
      liveSerials: live?.serials ?? [], liveCount: live?.count ?? 0, dispatched: dispatched.has(key(serial._id)) }]];
  }));
}

async function previewOuterPack(companyId, entries) {
  const ids = [...new Set(entries.map(({ lot }) => LOT_PACK_CODE.exec(lot?.packingKey || '')?.[1]).filter(Boolean))];
  const optionVersions = new Map();
  if (ids.length) {
    const options = await ItemPackingOption.find({ companyId, _id: { $in: ids } })
      .select('choiceCode revision baseOnly outerItemId history').lean();
    for (const option of options) {
      for (const version of [option, ...(option.history || [])]) {
        const baseOnly = version.baseOnly ?? (option.choiceCode === 10);
        optionVersions.set(approvedPackingKey(option._id, version.revision), baseOnly);
      }
    }
  }
  return lot => lot?.processStatus === 'PACKED' && (lot.packingKey?.startsWith('OPT-')
    ? optionVersions.get(lot.packingKey) !== true
    : !(lot.packingLabel === 'Plastic Bag' && lot.packagingComponents?.length));
}

export async function previewBlanketStock(actor, input) {
  const { companyId } = actor;
  const serialNos = blanketSerialSelection(input?.serialNos, { preview: true });
  const permissions = blanketActionPermissions(actor);
  if (!permissions.reprint) throw fail('Inventory access is needed', 403);
  const found = await loadRows(companyId, serialNos);
  const entries = [...found.values()];
  const company = entries.some(({ serial }) => !serial.traceSnapshot?.manufacturerName)
    ? await Company.findById(companyId).select('companyName').lean() : null;
  const olderCampaignIds = entries.filter(({ serial }) => serial.campaignId && !serial.traceSnapshot?.campaignName)
    .map(({ serial }) => serial.campaignId);
  const campaigns = olderCampaignIds.length
    ? byId(await Campaign.find({ companyId, _id: { $in: olderCampaignIds } }).select('name').lean()) : new Map();
  const isOuter = await previewOuterPack(companyId, entries);
  const batchAnchor = serialNos.map(serial => found.get(serial)).find(row => row?.batchKey)?.batchKey;
  return { rows: serialNos.map(serialNo => {
    const row = found.get(serialNo);
    if (!row) {
      const error = isValidInventorySerial(serialNo) ? 'Blanket roll was not found in this company.' : 'This is not a valid roll barcode.';
      return { serialNo, error, actions: Object.fromEntries(actions.map(action => [action, error])) };
    }
    const { serial, item, lot, warehouse, liveSerials, liveCount, batchKey } = row;
    const qualityReason = blanketQualityUnavailable(row);
    const batchError = serialNos.length > 1 && batchKey !== batchAnchor ? mixedBatchMessage : null;
    const isOuterPack = Boolean(isOuter(lot));
    const repackReason = row.dispatched || serial.state === 'RESERVED' || Number(lot?.reservedQuantity || 0) > 0
      ? 'Remove this roll from dispatch or its reservation first.'
      : !lot || lot.status !== 'OPEN' || lot.qualityStatus !== 'AVAILABLE' || serial.qualityStatus !== 'ACCEPTED'
        || serial.state !== 'AVAILABLE' || serial.baseQuantity !== 1 || !['AVAILABLE', 'PACKED'].includes(lot.processStatus)
        || item.status !== 'active' || warehouse?.status !== 'active' || key(serial.warehouseId) !== key(lot.warehouseId)
        ? 'Only available, accepted rolls at an active warehouse can be repacked.'
        : isOuterPack && (liveCount > MAX_BATCH || liveCount !== lot.onHandQuantity)
          ? 'This outer pack is not fully represented by scannable rolls. Contact inventory control.' : null;
    return {
      serialNo, item, warehouse, batchKey,
      ...(batchError && { error: batchError }),
      lot: lot ? { _id: lot._id, lotNo: lot.lotNo, packingKey: lot.packingKey, packingLabel: lot.packingLabel, processStatus: lot.processStatus,
        isOuterPack, ...(isOuterPack ? { serialNos: liveSerials.map(value => value.serialNo) } : {}) } : null,
      inventory: { state: serial.state, qualityStatus: serial.qualityStatus },
      weight: serial.catchQuantity, weightUom: serial.catchUom,
      label: serialTrace(serial, { item, lot, campaign: campaigns.get(key(serial.campaignId)), company }),
      actions: {
        hold: permissions.hold ? batchError || qualityReason : 'You do not have permission to hold inventory.',
        reject: permissions.reject ? batchError || qualityReason : 'You do not have permission to reject inventory.',
        reprint: batchError || reprintUnavailable(row),
        repack: permissions.repack ? batchError || repackReason : 'You do not have permission to repack inventory.',
      },
    };
  }) };
}

function reprintUnavailable(row) {
  if (!row || !ACTIVE_SERIAL.includes(row.serial.state) || row.lot?.status !== 'OPEN') {
    return 'Only labels for rolls that are still in stock can be reprinted here.';
  }
  if (row.serial.qualityStatus !== 'ACCEPTED' || row.lot.qualityStatus !== 'AVAILABLE') {
    return 'Held or rejected rolls cannot receive an accepted-product label.';
  }
  return null;
}

const reasonText = (value, required = true) => {
  const reason = typeof value === 'string' ? value.trim() : '';
  if ((required && !reason) || reason.length > 500) throw fail('Enter a reason up to 500 characters', 400, 'BLANKET_STOCK_REASON_REQUIRED');
  return reason || null;
};

export async function postBlanketStockAction(actor, input = {}) {
  const { companyId, actorId } = actor;
  const { action } = input;
  if (!['hold', 'reject', 'reprint'].includes(action)) throw fail('Choose a Blanket stock action');
  if (!blanketActionPermissions(actor)[action]) throw fail('This role cannot perform this stock action', 403, 'BLANKET_STOCK_FORBIDDEN');
  const serialNos = blanketSerialSelection(input.serialNos).sort();
  const reason = reasonText(input.reason, action !== 'reprint');
  const idempotencyKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (!idempotencyKey || idempotencyKey.length > 100) throw fail('A valid stock action reference is required', 400, 'IDEMPOTENCY_KEY_REQUIRED');
  const fingerprint = hash([action, serialNos, reason]);
  const auditFilter = { companyId, actorId, idempotencyKey };
  const result = (audit, duplicate) => {
    if (audit.fingerprint !== fingerprint) throw fail('That stock action reference already has a different selection', 409, 'BLANKET_ACTION_REFERENCE_CONFLICT');
    return { action, serialNos, count: serialNos.length, duplicate, transactionId: audit.transactionId };
  };

  try {
    return await runTransaction(async session => {
      const prior = await BlanketStockAction.findOne(auditFilter).session(session).lean();
      if (prior) return result(prior, true);
      const found = await loadRows(companyId, serialNos, session);
      const checked = serialNos.map(serialNo => {
        const row = found.get(serialNo);
        const error = !row ? 'Blanket roll was not found in this company.'
          : action === 'reprint' ? reprintUnavailable(row) : blanketQualityUnavailable(row);
        return { serialNo, row, error };
      });
      const errors = checked.filter(({ error }) => error).map(({ serialNo, error }) => ({ serialNo, error }));
      if (errors.length) throw fail('Some rolls are no longer eligible. Review the selection and try again.',
        409, 'BLANKET_ROLL_UNAVAILABLE', { rows: errors });
      const rows = checked.map(({ row }) => row);
      if (!oneStockBatch(rows.map(row => row.batchKey))) {
        throw fail(mixedBatchMessage, 409, 'BLANKET_STOCK_MIXED_BATCH');
      }
      const auditId = new mongoose.Types.ObjectId();
      let transactionId = null;
      if (action !== 'reprint') {
        const transaction = await postBlanketSerialQualityInSession(companyId, actorId, rows, {
          action, reason, idempotencyKey: `blanket-stock:${auditId}`, referenceId: String(auditId),
        }, session);
        transactionId = transaction._id;
      }
      if (action === 'hold') {
        await BlanketQualityHold.insertMany(rows.map(({ serial }) => ({
          companyId, serialId: serial._id, serialNo: serial.serialNo, itemId: serial.itemId,
          warehouseId: serial.warehouseId, lotId: serial.lotId, reason, requestedBy: actorId,
          requestTransactionId: transactionId,
        })), { session });
        await queueOperationsAlert({
          companyId, key: `blanket-quality-hold:${auditId}`, source: 'blanket_quality',
          title: 'Blanket quality hold needs review',
          body: `${rows.length} Blanket roll${rows.length === 1 ? ' was' : 's were'} put on hold. Open Today → Blanket quality reviews.`,
        }, { session });
      }
      const [audit] = await BlanketStockAction.create([{
        _id: auditId, ...auditFilter, action, fingerprint, serialNos, reason, transactionId,
      }], { session });
      return result(audit, false);
    });
  } catch (error) {
    if (error?.code === 11000) {
      const prior = await BlanketStockAction.findOne(auditFilter).lean();
      if (prior) return result(prior, true);
    }
    throw error;
  }
}

export async function listBlanketQualityHolds(actor, query = {}) {
  if (!blanketActionPermissions(actor).reject) throw fail('Quality review is not allowed for this role', 403, 'BLANKET_STOCK_FORBIDDEN');
  const { companyId } = actor;
  const filter = { companyId, status: 'OPEN' };
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit, 10) || 50));
  const [rows, total] = await Promise.all([
    BlanketQualityHold.find(filter).sort({ createdAt: 1, _id: 1 }).limit(limit)
      .select('serialNo reason createdAt requestedBy itemId warehouseId lotId')
      .populate({ path: 'itemId', match: { companyId }, select: 'name sku attributes' })
      .populate({ path: 'warehouseId', match: { companyId }, select: 'name code' })
      .populate({ path: 'lotId', match: { companyId }, select: 'lotNo packingLabel' })
      .populate({ path: 'requestedBy', select: 'fullName' }).lean(),
    BlanketQualityHold.countDocuments(filter),
  ]);
  return { total, rows: rows.map(({ itemId, warehouseId, lotId, requestedBy, ...rest }) => ({
    ...rest, item: itemId, warehouse: warehouseId, lot: lotId, requestedBy: requestedBy?.fullName || null,
  })) };
}

export async function resolveBlanketQualityHold(actor, holdId, input = {}) {
  if (!blanketActionPermissions(actor).reject) throw fail('Quality review is not allowed for this role', 403, 'BLANKET_STOCK_FORBIDDEN');
  if (!mongoose.isValidObjectId(holdId)) throw fail('The quality hold was not found', 404, 'BLANKET_HOLD_NOT_FOUND');
  const { decision } = input;
  if (!['release', 'reject'].includes(decision)) throw fail('Choose release or reject');
  const reason = reasonText(input.reason);
  const { companyId, actorId } = actor;
  const status = decision === 'release' ? 'RELEASED' : 'REJECTED';
  return runTransaction(async session => {
    const hold = await BlanketQualityHold.findOne({ companyId, _id: holdId }).session(session);
    if (!hold) throw fail('The quality hold was not found', 404, 'BLANKET_HOLD_NOT_FOUND');
    if (hold.status !== 'OPEN') {
      if (hold.status === status && hold.resolutionReason === reason && key(hold.resolvedBy) === key(actorId)) {
        return { _id: hold._id, status, duplicate: true };
      }
      throw fail('This hold has already been reviewed', 409, 'BLANKET_HOLD_ALREADY_REVIEWED');
    }
    const row = (await loadRows(companyId, [hold.serialNo], session)).get(hold.serialNo);
    const unavailable = row ? blanketQualityUnavailable({ ...row, target: 'resolution' }) : 'The held roll was not found.';
    if (unavailable || key(row?.serial._id) !== key(hold.serialId) || key(row?.lot?._id) !== key(hold.lotId)) {
      throw fail(unavailable || 'The held stock location changed. Contact inventory control.', 409, 'BLANKET_HOLD_STOCK_CHANGED');
    }
    const transaction = await postBlanketSerialQualityInSession(companyId, actorId, [row], {
      action: decision, reason, idempotencyKey: `blanket-hold-resolution:${hold._id}`, referenceId: String(hold._id),
    }, session);
    hold.set({ status, resolutionReason: reason, resolvedBy: actorId,
      resolvedAt: new Date(), resolutionTransactionId: transaction._id });
    await hold.save({ session });
    return { _id: hold._id, status, duplicate: false };
  });
}
