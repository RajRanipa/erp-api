import mongoose from 'mongoose';
import InventoryBalance from '../models/InventoryBalance.js';
import InventoryLot from '../models/InventoryLot.js';
import ProductionOrder, { activeProductionOrderStatuses } from '../models/ProductionOrder.js';
import Warehouse from '../models/Warehouse.js';
import {
  approvedPackingKey, hasPinnedPacking, isSingleBasePacking, matchesBomPackingLot,
} from './itemPackingOptionService.js';

const readyProcesses = ['AVAILABLE', 'PACKED'];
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
  const warehouseIds = await Warehouse.distinct('_id', { companyId, status: 'active' }).session(session || null);
  return InventoryBalance.aggregate([
    { $match: { companyId, warehouseId: { $in: warehouseIds }, itemId: { $in: itemIds }, qualityStatus: 'AVAILABLE',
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

export async function assessSalesFulfillment(companyId, orders, session, { boardDemand = false } = {}) {
  const itemIds = [...new Set(orders.flatMap(order => order.lines.map(line => String(line.itemId))))]
    .map(itemId => new mongoose.Types.ObjectId(itemId));
  if (!itemIds.length) return [];
  const tenantId = new mongoose.Types.ObjectId(String(companyId));
  const lots = await availableLots(tenantId, itemIds, session);
  const existingOrders = orders.filter(order => order._id && !order.cancelledAt);
  const canAssign = order => order.hasAssignableQuantity ?? !order.dispatchOrderId;
  const awaitingDispatch = existingOrders.filter(canAssign).map(order => order._id);
  const dispatchAssigned = existingOrders.filter(order => !canAssign(order)).map(order => order._id);
  const production = await ProductionOrder.aggregate([
    { $match: { companyId: tenantId, outputItemId: { $in: itemIds }, status: { $in: activeProductionOrderStatuses }, $or: [
      { sourceSalesOrderId: null },
      { sourceSalesOrderId: { $in: awaitingDispatch } },
      { sourceSalesOrderId: { $in: dispatchAssigned }, status: { $in: ['RELEASED', 'IN_PROGRESS'] } },
    ] } },
    { $lookup: { from: InventoryLot.collection.name, localField: 'outputLotIds', foreignField: '_id', as: 'workInProcess',
      pipeline: [
        { $match: { companyId: tenantId, status: 'OPEN', onHandQuantity: { $gt: 0 },
          qualityStatus: { $ne: 'REJECTED' }, processStatus: { $in: ['DRAWN', 'DRYING', 'DRIED_AWAITING_QC', 'EDGED'] } } },
        { $project: { onHandQuantity: 1 } },
      ] } },
    { $group: { _id: { itemId: '$outputItemId', salesId: '$sourceSalesOrderId', lineIndex: '$sourceSalesOrderLineIndex', status: '$status' },
      quantity: { $sum: { $add: [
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
  const plannedByItem = new Map();
  const plannedByLine = new Map();
  const runningItems = new Set();
  const runningLines = new Set();
  for (const { _id, quantity } of production) {
    const active = quantity > 0 && _id.status === 'IN_PROGRESS';
    if (_id.salesId) {
      const key = `${_id.salesId}:${_id.lineIndex}`;
      plannedByLine.set(key, (plannedByLine.get(key) || 0) + quantity);
      if (active) runningLines.add(key);
    } else {
      const key = String(_id.itemId);
      plannedByItem.set(key, (plannedByItem.get(key) || 0) + quantity);
      if (active) runningItems.add(key);
    }
  }

  return orders.map(order => {
    const usedStock = new Map();
    const usedProduction = new Map();
    const lineStatuses = [];
    const lineQuantitiesToPlan = [];
    // Let lines with packing constraints use matching lots before flexible lines.
    const indexes = order.lines.map((_, index) => index)
      .sort((a, b) => Number(hasPinnedPacking(order.lines[b])) - Number(hasPinnedPacking(order.lines[a])));
    for (const index of indexes) {
      const line = order.lines[index];
      const itemId = String(line.itemId);
      let shortage = Math.max(0, roundQuantity(line.quantity - (line.dispatchedQuantity || 0)
        - (line.reservations || []).reduce((total, row) => total + row.quantity, 0)));
      for (const lot of lotsByItem.get(itemId) || []) {
        if (!shortage) break;
        if (!matchesPacking(line, lot)) continue;
        if (hasPinnedPacking(line) && !isSingleBasePacking(line)
          && (lot.available !== lot.onHandQuantity || lot.available > shortage)) continue;
        const key = String(lot._id);
        const used = usedStock.get(key) || 0;
        const taken = Math.min(shortage, roundQuantity(lot.available - used));
        usedStock.set(key, used + taken);
        shortage = roundQuantity(shortage - taken);
        if (!shortage) break;
      }
      if (!shortage) {
        lineStatuses[index] = 'AVAILABLE';
        lineQuantitiesToPlan[index] = 0;
        continue;
      }
      let packing = 0;
      if (hasPinnedPacking(line)) {
        for (const lot of lotsByItem.get(itemId) || []) {
          if (matchesPacking(line, lot)) continue;
          const key = String(lot._id);
          const used = usedStock.get(key) || 0;
          const taken = Math.min(roundQuantity(shortage - packing), roundQuantity(lot.available - used));
          usedStock.set(key, used + taken);
          packing = roundQuantity(packing + taken);
          if (packing >= shortage) break;
        }
      }
      const productionShortage = roundQuantity(shortage - packing);
      if (!productionShortage) {
        lineStatuses[index] = 'NEEDS_PACKING';
        lineQuantitiesToPlan[index] = 0;
        continue;
      }
      const lineKey = `${order._id}:${index}`;
      const linked = roundQuantity(plannedByLine.get(lineKey) || 0);
      const uncovered = Math.max(0, roundQuantity(productionShortage - linked));
      const used = usedProduction.get(itemId) || 0;
      const remaining = roundQuantity((plannedByItem.get(itemId) || 0) - used);
      usedProduction.set(itemId, used + Math.min(uncovered, remaining));
      lineQuantitiesToPlan[index] = Math.max(0, roundQuantity(uncovered - remaining));
      lineStatuses[index] = remaining < uncovered ? 'NEEDS_PRODUCTION_PLANNING'
        : runningLines.has(lineKey) || (uncovered > 0 && runningItems.has(itemId)) ? 'IN_PRODUCTION'
          : 'IN_PRODUCTION_QUEUE';
    }
    const status = ['NEEDS_PRODUCTION_PLANNING', 'IN_PRODUCTION', 'IN_PRODUCTION_QUEUE', 'NEEDS_PACKING', 'AVAILABLE']
      .find(value => lineStatuses.includes(value));
    return { status, lineStatuses, ...(boardDemand && { lineQuantitiesToPlan }) };
  });
}
