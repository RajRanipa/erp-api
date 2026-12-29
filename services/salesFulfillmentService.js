import mongoose from 'mongoose';
import InventoryBalance from '../models/InventoryBalance.js';
import InventoryLot from '../models/InventoryLot.js';
import ProductionOrder from '../models/ProductionOrder.js';
import {
  approvedPackingKey, hasPinnedPacking, isSingleBasePacking, matchesBomPackingLot,
} from './itemPackingOptionService.js';

const readyProcesses = ['AVAILABLE', 'PACKED'];
const queuedStatuses = ['DRAFT', 'RELEASED', 'IN_PROGRESS'];
const roundQuantity = quantity => Number(quantity.toFixed(6));

function matchesPacking(line, lot) {
  if (!hasPinnedPacking(line)) return true;
  if (line.packingBomId) return matchesBomPackingLot(line, lot);
  if (lot.packingKey === approvedPackingKey(line.packingOptionId, line.packingOptionRevision)) return true;
  return isSingleBasePacking(line) && lot.processStatus === 'PACKED'
    && ['MANUAL_RECEIPT', 'PROD_GATEWAY'].includes(lot.sourceType)
    && lot.packingLabel === 'Plastic Bag' && /^PACK-[A-F0-9]{20}$/.test(lot.packingKey || '')
    && (lot.packagingComponents || []).some(component => !line.packingItemId
      || (String(component.itemId) === String(line.packingItemId) && component.quantity === 1));
}

async function availableLots(companyId, itemIds, session) {
  return InventoryBalance.aggregate([
    { $match: { companyId, itemId: { $in: itemIds }, qualityStatus: 'AVAILABLE',
      processStatus: { $in: readyProcesses }, available: { $gt: 0 } } },
    { $group: { _id: '$lotId', available: { $sum: '$available' } } },
    { $lookup: { from: InventoryLot.collection.name, localField: '_id', foreignField: '_id', as: 'lot',
      pipeline: [
        { $match: { companyId, status: 'OPEN', qualityStatus: 'AVAILABLE',
          processStatus: { $in: readyProcesses }, onHandQuantity: { $gt: 0 } } },
        { $project: { itemId: 1, onHandQuantity: 1, processStatus: 1, packingKey: 1, packingLabel: 1,
          sourceType: 1, packagingComponents: 1 } },
      ] } },
    { $unwind: '$lot' },
    { $set: { 'lot.available': { $min: ['$available', '$lot.onHandQuantity'] } } },
    { $replaceWith: '$lot' },
  ]).session(session || null);
}

export async function assessSalesFulfillment(companyId, orders, session) {
  const itemIds = [...new Set(orders.flatMap(order => order.lines.map(line => String(line.itemId))))]
    .map(itemId => new mongoose.Types.ObjectId(itemId));
  if (!itemIds.length) return [];
  const tenantId = new mongoose.Types.ObjectId(String(companyId));
  const lots = await availableLots(tenantId, itemIds, session);
  const production = await ProductionOrder.aggregate([
    { $match: { companyId: tenantId, outputItemId: { $in: itemIds }, status: { $in: queuedStatuses } } },
    { $lookup: { from: InventoryLot.collection.name, localField: 'outputLotIds', foreignField: '_id', as: 'workInProcess',
      pipeline: [
        { $match: { companyId: tenantId, status: 'OPEN', onHandQuantity: { $gt: 0 },
          qualityStatus: { $ne: 'REJECTED' }, processStatus: { $in: ['DRAWN', 'DRYING', 'DRIED_AWAITING_QC', 'EDGED'] } } },
        { $project: { onHandQuantity: 1 } },
      ] } },
    { $group: { _id: '$outputItemId', quantity: { $sum: { $add: [
      { $max: [0, { $subtract: ['$plannedQuantity', { $ifNull: ['$actualOutputQuantity', 0] }] }] },
      { $sum: '$workInProcess.onHandQuantity' },
    ] } } } },
  ]).session(session || null);

  const lotsByItem = new Map();
  for (const lot of lots) {
    const key = String(lot.itemId);
    if (!lotsByItem.has(key)) lotsByItem.set(key, []);
    lotsByItem.get(key).push(lot);
  }
  const plannedByItem = new Map(production.map(row => [String(row._id), row.quantity]));

  return orders.map(order => {
    const usedStock = new Map();
    const usedProduction = new Map();
    const lineStatuses = [];
    // Let lines with packing constraints use matching lots before flexible lines.
    const indexes = order.lines.map((_, index) => index)
      .sort((a, b) => Number(hasPinnedPacking(order.lines[b])) - Number(hasPinnedPacking(order.lines[a])));
    for (const index of indexes) {
      const line = order.lines[index];
      const itemId = String(line.itemId);
      let shortage = line.quantity;
      for (const lot of lotsByItem.get(itemId) || []) {
        if (!matchesPacking(line, lot)) continue;
        const key = String(lot._id);
        const used = usedStock.get(key) || 0;
        const taken = Math.min(shortage, roundQuantity(lot.available - used));
        usedStock.set(key, used + taken);
        shortage = roundQuantity(shortage - taken);
        if (!shortage) break;
      }
      if (!shortage) {
        lineStatuses[index] = 'AVAILABLE';
        continue;
      }
      const used = usedProduction.get(itemId) || 0;
      const remaining = roundQuantity((plannedByItem.get(itemId) || 0) - used);
      usedProduction.set(itemId, used + Math.min(shortage, remaining));
      lineStatuses[index] = remaining >= shortage ? 'IN_PRODUCTION_QUEUE' : 'NEEDS_PRODUCTION_PLANNING';
    }
    const status = lineStatuses.includes('NEEDS_PRODUCTION_PLANNING') ? 'NEEDS_PRODUCTION_PLANNING'
      : lineStatuses.includes('IN_PRODUCTION_QUEUE') ? 'IN_PRODUCTION_QUEUE' : 'AVAILABLE';
    return { status, lineStatuses };
  });
}
