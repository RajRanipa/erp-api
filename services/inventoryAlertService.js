import mongoose from 'mongoose';
import InventoryAlertCheck from '../models/InventoryAlertCheck.js';
import InventoryBalance from '../models/InventoryBalance.js';
import ItemMaster from '../models/ItemMaster.js';
import Warehouse from '../models/Warehouse.js';
import { queueOperationsAlert } from './operationsAlertService.js';

const EPSILON = 1e-9;
const pendingTransactions = new WeakMap();
const pendingFailureAlerts = new WeakMap();
const number = value => Number(value || 0);
const displayNumber = value => new Intl.NumberFormat('en-IN', {
  maximumFractionDigits: 3,
}).format(number(value));
const displayDateTime = value => new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  dateStyle: 'medium',
  timeStyle: 'short',
}).format(value ? new Date(value) : new Date());

const itemLabel = item => `${item?.name || 'Unknown item'} (${item?.sku || item?._id || 'unknown'})`;
const optionalLine = (label, value) => value ? `${label}: ${value}` : null;

export function buildLowStockMessage({
  item,
  stock,
  movement,
  transaction,
  warehouseNames = [],
}) {
  const minimum = number(item.minimumStock);
  const available = number(stock.available);
  const shortage = Math.max(0, minimum - available);
  const movementLabel = movement.netQuantity > 0 ? 'IN' : 'OUT';
  const availableMovementLabel = movement.availableDelta > 0 ? 'IN' : 'OUT';
  return [
    '⚠️ ERP LOW STOCK ALERT',
    `Item: ${itemLabel(item)}`,
    optionalLine('Class', item.itemClassId?.name || item.itemClassId?.code),
    optionalLine('Family', item.familyId?.name || item.familyId?.code),
    `Available stock: ${displayNumber(available)} ${item.baseUom}`,
    `Physical on hand: ${displayNumber(stock.onHand)} ${item.baseUom}`,
    `Minimum stock: ${displayNumber(minimum)} ${item.baseUom}`,
    `Shortage: ${displayNumber(shortage)} ${item.baseUom}`,
    Math.abs(movement.netQuantity) > EPSILON
      ? `Latest movement: ${movementLabel} ${displayNumber(Math.abs(movement.netQuantity))} ${item.baseUom}`
      : null,
    Number.isFinite(movement.availableDelta)
      && Math.abs(movement.availableDelta) > EPSILON
      && Math.abs(movement.availableDelta - movement.netQuantity) > EPSILON
      ? `Usable-stock change: ${availableMovementLabel} ${displayNumber(Math.abs(movement.availableDelta))} ${item.baseUom}`
      : null,
    optionalLine('Warehouse', warehouseNames.join(', ')),
    optionalLine('Transaction', transaction?.transactionNo),
    optionalLine('Reference', [transaction?.referenceType, transaction?.referenceId]
      .filter(Boolean).join(' / ')),
    `Checked at: ${displayDateTime()}`,
    'Action: Replenish this item or correct its minimum-stock setting.',
  ].filter(Boolean).join('\n');
}

export function buildInsufficientAccountingStockMessage({
  item,
  requestedQuantity,
  balance,
  context = {},
  operationalStock = {},
  warehouseName = null,
}) {
  const availableAccounting = number(balance?.quantity);
  const shortage = Math.max(0, number(requestedQuantity) - availableAccounting);
  const averageCost = number(balance?.movingAverageCost);
  return [
    '🚫 ERP INVENTORY ISSUE BLOCKED',
    'Reason: Accounting stock is insufficient for this issue.',
    `Item: ${itemLabel(item)}`,
    `Requested issue: ${displayNumber(requestedQuantity)} ${item?.baseUom || 'unit'}`,
    `Accounting stock: ${displayNumber(availableAccounting)} ${item?.baseUom || 'unit'}`,
    `Operational available: ${displayNumber(operationalStock.available)} ${item?.baseUom || 'unit'}`,
    `Physical on hand: ${displayNumber(operationalStock.onHand)} ${item?.baseUom || 'unit'}`,
    `Shortage: ${displayNumber(shortage)} ${item?.baseUom || 'unit'}`,
    `Moving average cost: ${displayNumber(averageCost)} ${balance?.currency || 'INR'} per ${item?.baseUom || 'unit'}`,
    `Requested accounting value: ${displayNumber(number(requestedQuantity) * averageCost)} ${balance?.currency || 'INR'}`,
    optionalLine('Warehouse', warehouseName),
    optionalLine('Operation', context.operation),
    optionalLine('Reference', [context.referenceType, context.referenceId]
      .filter(Boolean).join(' / ')),
    `Detected at: ${displayDateTime()}`,
    'Action: Receive or adjust accounting stock, reconcile it with operational stock, then retry.',
  ].filter(Boolean).join('\n');
}

const objectId = value => value instanceof mongoose.Types.ObjectId
  ? value : new mongoose.Types.ObjectId(value);
const emptyStock = () => ({ onHand: 0, available: 0 });

async function operationalStockByItem(companyId, itemIds) {
  if (!itemIds.length) return new Map();
  const rows = await InventoryBalance.aggregate([
    { $match: { companyId: objectId(companyId), itemId: { $in: itemIds.map(objectId) } } },
    {
      $group: {
        _id: '$itemId',
        onHand: { $sum: '$onHand' },
        available: { $sum: '$available' },
      },
    },
  ]);
  return new Map(rows.map(({ _id, onHand, available }) => [
    String(_id), { onHand: number(onHand), available: number(available) },
  ]));
}

async function operationalStock(companyId, itemId) {
  return (await operationalStockByItem(companyId, [itemId])).get(String(itemId)) ?? emptyStock();
}

async function queueBlockedIssueAlert(text, details) {
  try {
    const hour = Math.floor(Date.now() / (60 * 60_000));
    await queueOperationsAlert({
      key: `insufficient-accounting-stock:${details.itemId}:${hour}`,
      companyId: details.companyId, source: 'inventory', title: 'ERP inventory issue blocked', body: text,
    });
    return true;
  } catch (error) {
    // Inventory posting and its original validation error must never be replaced
    // by a notification-provider/configuration failure.
    console.error('[inventory-alert:insufficient-accounting-stock:failed]', {
      ...details,
      error: error?.message || String(error),
    });
    return false;
  }
}

export async function sendInsufficientAccountingStockAlert({
  companyId,
  item,
  itemId,
  requestedQuantity,
  balance,
  context = {},
}) {
  try {
    const resolvedItem = item || await ItemMaster.findOne({ _id: itemId, companyId })
      .select('name sku baseUom')
      .lean();
    const [stock, warehouse] = await Promise.all([
      operationalStock(companyId, itemId),
      context.warehouseId
        ? Warehouse.findOne({ _id: context.warehouseId, companyId }).select('name code').lean()
        : null,
    ]);
    const text = buildInsufficientAccountingStockMessage({
      item: resolvedItem || { _id: itemId },
      requestedQuantity,
      balance,
      context,
      operationalStock: stock,
      warehouseName: warehouse ? (warehouse.name || warehouse.code) : null,
    });
    return queueBlockedIssueAlert(text, {
      companyId: String(companyId),
      itemId: String(itemId),
      requestedQuantity,
      accountingQuantity: number(balance?.quantity),
    });
  } catch (error) {
    console.error('[inventory-alert:insufficient-accounting-stock:build-failed]', {
      companyId: String(companyId),
      itemId: String(itemId),
      error: error?.message || String(error),
    });
    return false;
  }
}

export function queueInventoryTransactionAlerts(session, transaction) {
  if (!session || !transaction) return;
  const queued = pendingTransactions.get(session) || [];
  const now = new Date();
  queued.push({ _id: transaction._id, companyId: transaction.companyId, queuedAt: now, nextAttemptAt: now });
  pendingTransactions.set(session, queued);
}

// Called inside withTransaction. Either every check commits with its stock
// movement, or none do. A transaction retry starts with a fresh list.
export async function persistInventoryAlertChecks(session) {
  const queued = pendingTransactions.get(session);
  if (!queued?.length) return;
  await InventoryAlertCheck.insertMany(queued, { session, ordered: true });
  pendingTransactions.delete(session);
}

export function resetInventoryTransactionAlerts(session) {
  if (!session) return;
  pendingTransactions.delete(session);
  pendingFailureAlerts.delete(session);
}

export function queueInsufficientAccountingStockAlert(session, alert) {
  if (!session || !alert) return;
  pendingFailureAlerts.set(session, alert);
}

export function summarizeInventoryMovements(entries = []) {
  const movements = new Map();
  for (const entry of entries) {
    const key = String(entry.itemId);
    const current = movements.get(key) || {
      itemId: entry.itemId,
      netQuantity: 0,
      availableDelta: 0,
      warehouseIds: new Set(),
    };
    const direction = entry.direction === 'IN' ? 1 : -1;
    current.netQuantity += direction * number(entry.quantity);
    if (
      entry.qualityStatus === 'AVAILABLE'
      && ['AVAILABLE', 'PACKED'].includes(entry.processStatus)
    ) {
      current.availableDelta += direction * number(entry.quantity);
    }
    if (entry.warehouseId) current.warehouseIds.add(String(entry.warehouseId));
    movements.set(key, current);
  }
  return [...movements.values()].filter(row => (
    Math.abs(row.netQuantity) > EPSILON || Math.abs(row.availableDelta) > EPSILON
  ));
}

export async function lowStockAlertsForTransaction(transaction, queuedAt) {
  const companyId = transaction.companyId;
  const changed = summarizeInventoryMovements(transaction.entries);
  if (!changed.length) return [];
  const itemIds = changed.map(row => row.itemId);
  const items = await ItemMaster.find({
    _id: { $in: itemIds },
    companyId,
    status: 'active',
    'capabilities.inventory': true,
    minimumStock: { $gt: 0 },
  })
    .select('name sku baseUom minimumStock familyId itemClassId')
    .populate({ path: 'familyId', select: 'name code', match: { companyId } })
    .populate({ path: 'itemClassId', select: 'name code', match: { companyId } })
    .lean();
  const itemById = new Map(items.map(item => [String(item._id), item]));
  const stockByItem = await operationalStockByItem(companyId, items.map(item => item._id));
  const alerts = changed.flatMap(movement => {
    const item = itemById.get(String(movement.itemId));
    if (!item) return [];
    const stock = stockByItem.get(String(movement.itemId)) ?? emptyStock();
    return stock.available + EPSILON < number(item.minimumStock) ? [{ movement, item, stock }] : [];
  });
  const warehouseIds = [...new Set(alerts.flatMap(({ movement }) => [...movement.warehouseIds]))];
  const warehouses = warehouseIds.length
    ? await Warehouse.find({ _id: { $in: warehouseIds }, companyId }).select('name code').lean()
    : [];
  // Keep the same hourly deduplication key across retries and restarts.
  const hour = Math.floor(+queuedAt / (60 * 60_000));
  return alerts.map(({ movement, item, stock }) => ({
    key: `low-stock:${item._id}:${hour}`,
    companyId,
    source: 'inventory',
    title: 'ERP low stock',
    body: buildLowStockMessage({
      item,
      stock,
      movement,
      transaction,
      warehouseNames: warehouses.filter(row => movement.warehouseIds.has(String(row._id)))
        .map(row => row.name || row.code),
    }),
  }));
}

export async function flushInventoryFailureAlerts(session) {
  const alert = pendingFailureAlerts.get(session);
  pendingFailureAlerts.delete(session);
  if (alert) await sendInsufficientAccountingStockAlert(alert);
}
