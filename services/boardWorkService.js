import mongoose from 'mongoose';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemMaster from '../models/ItemMaster.js';
import { AppError } from '../utils/errorHandler.js';
import { factoryDay, factoryOccurrenceFromDate } from '../utils/factoryDate.js';
import { postMaterialIssueInSession, runTransaction } from './inventoryService.js';

const fail = (message, code = 'INVALID_BOARD_MIX') => new AppError(message, { statusCode: 400, code });
const mixReference = 'BOARD_MIX';
const outputReferences = {
  BOARD_DRAW: 'drawn', BOARD_DRIED_AWAITING_QC: 'dried', BOARD_EDGED: 'edged', BOARD_PACKING: 'packed', BOARD_QC: 'rejected',
};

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
      status: 'active', 'capabilities.consumable': true, 'capabilities.inventory': true }).session(session);
    if (count !== lines.length) throw fail('Select active consumable stock items for the mix.');
    const { transaction } = await postMaterialIssueInSession(companyId, actorId, {
      idempotencyKey: key, referenceType: mixReference, referenceId,
      note: String(input.note || '').trim().slice(0, 500), lines,
    }, session);
    return transaction;
  });
}

export async function boardWorkDay(companyId, date = factoryOccurrenceFromDate(new Date()).date) {
  const day = factoryDay(date, 'Work date');
  const transactions = await InventoryTransaction.find({
    companyId, status: 'POSTED', referenceType: { $in: [mixReference, ...Object.keys(outputReferences)] },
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
