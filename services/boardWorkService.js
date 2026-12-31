import mongoose from 'mongoose';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemClass from '../models/ItemClass.js';
import ItemMaster from '../models/ItemMaster.js';
import { AppError } from '../utils/errorHandler.js';
import { factoryDay, factoryOccurrenceFromDate } from '../utils/factoryDate.js';
import { postMaterialIssueInSession, reverseMixingMaterialIssueInSession, runTransaction } from './inventoryService.js';
import { listItemMasters } from './itemMasterService.js';

const fail = (message, code = 'INVALID_BOARD_MIX') => new AppError(message, { statusCode: 400, code });
const mixReference = 'BOARD_MIX';
const outputReferences = {
  BOARD_DRAW: 'drawn', BOARD_DRIED_AWAITING_QC: 'dried', BOARD_EDGED: 'edged', BOARD_PACKING: 'packed', BOARD_QC: 'rejected',
};

async function boardIngredientFilter(companyId, session = null) {
  const classes = await ItemClass.distinct('_id', {
    companyId, code: { $nin: ['PACKAGING', 'FINISHED_GOOD'] },
  }).session(session);
  return { itemClassId: { $in: classes }, status: 'active',
    'capabilities.consumable': true, 'capabilities.inventory': true };
}

export async function listBoardIngredients(companyId, { search, limit, cursor } = {}) {
  return listItemMasters(companyId, { search, limit, cursor, view: 'picker', searchMode: 'picker' },
    await boardIngredientFilter(companyId));
}

export async function recordBoardMix(companyId, actorId, input) {
  const { warehouseId, materials, idempotencyKey } = input;
  if (!mongoose.isObjectIdOrHexString(warehouseId) || typeof idempotencyKey !== 'string'
    || !/^[a-zA-Z0-9._:-]{1,120}$/.test(idempotencyKey)
    || !Array.isArray(materials) || !materials.length || materials.length > 30) {
    throw fail('Choose a warehouse and enter up to 30 materials for this mix.');
  }
  const identifiers = new Set();
  const lines = materials.map(row => {
    const quantity = Number(row?.quantity);
    if (!mongoose.isObjectIdOrHexString(row?.itemId) || !Number.isFinite(quantity) || quantity < 0.000001
      || Number(quantity.toFixed(6)) !== quantity) throw fail('Enter an item and a positive quantity on each row.');
    const itemId = String(row.itemId).toLowerCase();
    if (identifiers.has(itemId)) throw fail('Combine repeated ingredients into one row.');
    identifiers.add(itemId);
    return { itemId, warehouseId, quantity };
  });
  const key = `board-mix:${idempotencyKey}`;
  const referenceId = String(input.batchNo || '').trim().slice(0, 100) || idempotencyKey;
  return runTransaction(async session => {
    const previous = await InventoryTransaction.findOne({ companyId, idempotencyKey: key }).session(session).lean();
    if (previous) {
      if (previous.referenceType !== mixReference || previous.referenceId !== referenceId
        || previous.entries.length !== lines.length || previous.entries.some((row, index) => {
          const line = lines[index];
          return String(row.itemId) !== line.itemId || String(row.warehouseId) !== String(warehouseId) || row.quantity !== line.quantity;
        })) throw fail('This request key was already used for a different mix.', 'BOARD_MIX_KEY_CONFLICT');
      return previous;
    }
    const count = await ItemMaster.countDocuments({ companyId, _id: { $in: [...identifiers] },
      ...await boardIngredientFilter(companyId, session) }).session(session);
    if (count !== lines.length) {
      throw fail('Choose stocked ingredients for the mix. Packaging and finished goods cannot be used.',
        'INVALID_BOARD_MIX_INGREDIENT');
    }
    const { transaction } = await postMaterialIssueInSession(companyId, actorId, {
      idempotencyKey: key, referenceType: mixReference, referenceId,
      note: String(input.note || '').trim().slice(0, 500), lines,
    }, session);
    return transaction;
  });
}

export function voidBoardMix(companyId, actorId, id, input = {}) {
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!mongoose.isObjectIdOrHexString(id) || !reason || reason.length > 500) throw fail('Enter a valid mix and a reason for voiding it.');
  return runTransaction(async session => {
    const issue = await InventoryTransaction.findOneAndUpdate(
      { companyId, _id: id, type: 'ISSUE', referenceType: mixReference, status: 'POSTED' },
      { $set: { status: 'REVERSED' } }, { session, context: 'inventoryReversal' },
    ).lean();
    if (!issue) throw new AppError('This Board mix was not found or has already been voided.', { statusCode: 409, code: 'BOARD_MIX_NOT_OPEN' });
    return reverseMixingMaterialIssueInSession(companyId, actorId, {
      issueTransactionId: issue._id, idempotencyKey: `void-board-mix:${issue._id}`,
      referenceId: issue.referenceId, reason, note: 'Board mixing ingredients restored',
    }, session, { board: true });
  });
}

export async function boardWorkDay(companyId, date = factoryOccurrenceFromDate(new Date()).date, { mixingOnly = false } = {}) {
  const day = factoryDay(date, 'Work date');
  const transactions = await InventoryTransaction.find({
    companyId, status: 'POSTED', referenceType: { $in: mixingOnly ? [mixReference] : [mixReference, ...Object.keys(outputReferences)] },
    effectiveAt: { $gte: day.toJSDate(), $lt: day.plus({ days: 1 }).toJSDate() },
  }).select('referenceType referenceId effectiveAt transactionNo createdBy note entries.itemId entries.baseUom entries.quantity entries.direction entries.qualityStatus')
    .sort({ effectiveAt: -1 }).populate('entries.itemId', 'sku name').populate('createdBy', 'fullName').lean();
  const totals = { mixes: 0, drawn: 0, dried: 0, edged: 0, packed: 0, rejected: 0 };
  const ingredients = new Map();
  for (const entry of transactions) {
    if (entry.referenceType === mixReference) {
      totals.mixes++;
      for (const line of entry.entries) {
        const key = String(line.itemId?._id || line.itemId);
        const total = ingredients.get(key) || { item: line.itemId, uom: line.baseUom, quantity: 0 };
        total.quantity = Number((total.quantity + line.quantity).toFixed(6));
        ingredients.set(key, total);
      }
      continue;
    }
    const field = outputReferences[entry.referenceType];
    totals[field] += entry.entries.filter(line => line.direction === 'IN'
      && (field !== 'rejected' || line.qualityStatus === 'REJECTED'))
      .reduce((total, line) => total + line.quantity, 0);
  }
  return { date, totals, ingredients: [...ingredients.values()], transactions };
}
