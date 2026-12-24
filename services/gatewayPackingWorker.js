import { createHash } from 'node:crypto';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import { AppError } from '../utils/errorHandler.js';
import { gatewayFailureResult } from './gatewayRecoveryPolicy.js';
import { postApprovedPacking } from './inventoryService.js';

const retryMs = 5 * 60_000;
const sameId = (a, b) => a != null && b != null && String(a) === String(b);
const review = message => new AppError(message, { statusCode: 409, code: 'GATEWAY_PACK_GROUP_INVALID' });

async function closeGroup(scope, rows, first) {
  const n = first.unitsPerPack;
  const option = first.packingSelection;
  const choiceCode = first.packingTypeCode == null ? first.packingChoiceCode : option?.choiceCode;
  if (!option?.packingItemId || !option.packingOptionId || option.baseOnly !== false ||
    !Number.isInteger(choiceCode) || !Number.isInteger(n) || n < 1 || n > 32767) {
    throw review('Check the HMI outer packing option and pack size.');
  }
  const slots = new Set();
  for (const row of rows) {
    if (!Number.isInteger(row.packingMemberNo) || row.packingMemberNo < 1 || row.packingMemberNo > n || slots.has(row.packingMemberNo)) {
      throw review('The HMI pack contains a missing, invalid or repeated roll position.');
    }
    slots.add(row.packingMemberNo);
    if (row.productCode !== 1 || row.scaleNo !== 1 || row.statusOk !== true || row.unitsPerPack !== n
      || row.packingTypeCode !== first.packingTypeCode || row.packingChoiceCode !== first.packingChoiceCode || row.batchNo !== first.batchNo
      || !sameId(row.campaign, first.campaign)) throw review('The rolls have different batches, campaigns or packing settings.');
    if (row.packingGroupStatus === 'REVIEW_REQUIRED') throw review(row.packingGroupError || 'Review the packing selection on this group.');
    if (row.basePackingNeedsReview) throw review('Confirm the inner plastic bag in Inventory before closing this pack.');
    if (!row.inventoryPosted) continue;
    const selected = row.packingSelection;
    if (row.inventoryStatus !== 'POSTED' || !sameId(row.itemId, first.itemId)
      || selected?.status !== 'MATCHED' || !sameId(selected.itemId, row.itemId) || selected.baseOnly !== false
      || !sameId(selected.packingOptionId, option.packingOptionId) || selected.revision !== option.revision
      || selected.choiceCode !== option.choiceCode || !sameId(selected.packingItemId, option.packingItemId)) {
      throw review('The rolls do not share one finished SKU and approved outer packing revision.');
    }
  }
  const posted = rows.filter(row => row.inventoryPosted).length;
  if (posted < n) return { wait: `Waiting for posted rolls (${posted}/${n}).` };
  const serialNos = rows.map(row => row.inventorySerialNo);
  if (serialNos.some(no => !no) || new Set(serialNos).size !== n) throw review('The pack must contain a distinct serial for each roll.');

  // Use the original receipt warehouse even if the stock moved before a retry.
  // postApprovedPacking checks current serial availability in its transaction.
  const receipts = await InventoryTransaction.find({ companyId: scope.companyId, status: 'POSTED',
    _id: { $in: rows.map(row => row.inventoryTransactionId) }, referenceType: 'PROD_GATEWAY_PACKED_BLANKET' })
    .select('referenceId entries.itemId entries.warehouseId entries.direction entries.serialIds').lean();
  const byId = new Map(receipts.map(tx => [String(tx._id), tx]));
  let warehouseId;
  for (const row of rows) {
    const tx = byId.get(String(row.inventoryTransactionId));
    const entry = tx?.entries.find(e => e.direction === 'IN' && sameId(e.itemId, row.itemId)
      && e.serialIds?.some(serialId => sameId(serialId, row.inventorySerialId)));
    if (!entry || !sameId(tx.referenceId, row._id) || (warehouseId && !sameId(warehouseId, entry.warehouseId))) {
      throw review('Check the original roll receipts, serials and warehouse before closing this pack.');
    }
    warehouseId = entry.warehouseId;
  }
  const reference = createHash('sha256').update(JSON.stringify([
    String(scope.companyId), scope.gatewayId, scope.scaleNo, scope.packingGroupId,
  ])).digest('hex').toUpperCase();
  async function markClosed(transactionId, session) {
    const result = await ProductionBlanketRoll.updateMany({
      ...scope, _id: { $in: rows.map(row => row._id) }, packingGroupStatus: 'READY',
    }, { $set: { packingGroupStatus: 'CLOSED', packingGroupTransactionId: transactionId },
      $unset: { packingGroupError: '', packingGroupNextAttemptAt: '' } }, { session });
    if (session && result.matchedCount !== n) throw review('Pack membership changed while closing. Check the roll group.');
  }
  const { transaction, duplicate } = await postApprovedPacking(scope.companyId, null, {
    packNo: `GW-${reference}`, itemId: first.itemId, warehouseId, quantity: n, serialNos,
    optionId: option.packingOptionId, revision: option.revision,
  }, { choiceCode, hmiPackingType: first.packingTypeCode, packingItemId: option.packingItemId, markClosed });
  if (transaction.status === 'REVERSED') throw review('The packing transaction was reversed. Review the group in Inventory.');
  if (duplicate) {
    const packed = transaction.packing;
    if (transaction.status !== 'POSTED' || transaction.referenceType !== 'APPROVED_PACKING' ||
      packed?.choiceCode !== choiceCode || packed.unitsPerPack !== n || !sameId(packed.outerItemId, option.packingItemId)) {
      throw review('The existing packing transaction does not match the recorded outer material and capacity.');
    }
    await markClosed(transaction._id);
  }
  return {};
}

// Two workers may see the same group. The approved packing transaction uses
// a stable, scoped pack number and a fingerprint of its exact contents.
export async function processGatewayPackingGroup(now = new Date()) {
  const first = await ProductionBlanketRoll.findOne({ packingGroupNextAttemptAt: { $lte: now } })
    .sort({ packingGroupNextAttemptAt: 1, _id: 1 }).lean();
  if (!first) return false;
  const { companyId, gatewayId, scaleNo, packingGroupId } = first;
  const scope = { companyId, gatewayId, scaleNo, packingGroupId };
  const ready = { ...scope, packingGroupStatus: 'READY' };
  if (first.packingGroupStatus === 'REVIEW_REQUIRED') {
    // Keep this member due until even parked peers are marked. A new member
    // joining later still sees the retained review when it reads the group.
    await ProductionBlanketRoll.updateMany(ready, { $set: {
      packingGroupStatus: 'REVIEW_REQUIRED', packingGroupError: first.packingGroupError || 'Review the packing selection on this group.',
    }, $unset: { packingGroupNextAttemptAt: '' } });
    await ProductionBlanketRoll.updateOne({ _id: first._id, packingGroupStatus: 'REVIEW_REQUIRED' }, { $unset: { packingGroupNextAttemptAt: '' } });
    return true;
  }
  const rows = await ProductionBlanketRoll.find(scope)
    .limit(Math.max(1, Math.min(32767, first.unitsPerPack || 1)) + 1)
    .select('campaign productCode statusOk scaleNo batchNo itemId inventoryPosted inventoryStatus inventoryTransactionId inventorySerialNo inventorySerialId'
      + ' basePackingNeedsReview unitsPerPack packingTypeCode packingChoiceCode packingSelection packingMemberNo packingGroupStatus packingGroupError').lean();
  try {
    const { wait } = await closeGroup(scope, rows, first);
    if (wait) {
      // A later member wakes the group by setting its own due time when posted.
      // Leave members that posted after our read alone.
      const observedIds = rows.filter(row => row.inventoryPosted && row.packingGroupStatus === 'READY').map(row => row._id);
      await ProductionBlanketRoll.updateMany({ ...ready, _id: { $in: observedIds }, packingGroupNextAttemptAt: { $lte: now } },
        { $set: { packingGroupError: wait }, $unset: { packingGroupNextAttemptAt: '' } });
    }
  } catch (error) {
    const { retryTechnical, message } = gatewayFailureResult(error);
    const retry = retryTechnical || ['INSUFFICIENT_STOCK', 'INSUFFICIENT_COST_BALANCE'].includes(error.code);
    const fields = retry ? { packingGroupError: message, packingGroupNextAttemptAt: new Date(+now + retryMs) }
      : { packingGroupStatus: 'REVIEW_REQUIRED', packingGroupError: message };
    if (error.code === 'PACKING_OPTION_STALE' || error.code === 'PACKING_MATERIAL_MISMATCH') {
      // An option matched at weighing but changed before the final roll arrived.
      fields.packingChoiceAlertPending = true;
    }
    await ProductionBlanketRoll.updateMany(ready, retry ? { $set: fields } : { $set: fields, $unset: { packingGroupNextAttemptAt: '' } });
  }
  return true;
}

let running = false;
let timer;
export function startGatewayPackingWorker() {
  if (timer) return;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (let i = 0; i < 10; i++) {
        if (!await processGatewayPackingGroup()) break;
      }
    } catch (error) {
      console.warn('[gateway:packing-worker]', { errorType: error.name });
    } finally {
      running = false;
    }
  };
  timer = setInterval(tick, 10_000);
  timer.unref();
}
