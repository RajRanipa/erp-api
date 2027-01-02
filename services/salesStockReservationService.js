import InventoryBalance from '../models/InventoryBalance.js';
import InventoryLot from '../models/InventoryLot.js';
import Warehouse from '../models/Warehouse.js';
import { AppError } from '../utils/errorHandler.js';
import { dispatchPackingFilter, hasPinnedPacking, isSingleBasePacking } from './itemPackingOptionService.js';

const round = value => Number(value.toFixed(6));
const stockChanged = () => new AppError('Stock changed while updating the order reservation. Try again.', {
  statusCode: 409, code: 'SALES_RESERVATION_CONFLICT',
});

export async function reserveSalesStock(companyId, lines, session, { lotId, warehouseId } = {}) {
  const warehouseIds = await Warehouse.distinct('_id', {
    companyId, status: 'active', ...(warehouseId && { _id: warehouseId }),
  }).session(session);
  const indexes = lines.map((_, index) => index)
    .sort((a, b) => Number(hasPinnedPacking(lines[b])) - Number(hasPinnedPacking(lines[a])));
  for (const index of indexes) {
    const line = lines[index];
    const reservations = line.reservations || [];
    let remaining = round(line.quantity - (line.dispatchedQuantity || 0) - reservations.reduce((total, row) => total + row.quantity, 0));
    if (remaining <= 0) continue;
    const pinned = hasPinnedPacking(line);
    const wholePack = pinned && !isSingleBasePacking(line);
    const lots = await InventoryLot.find({
      companyId, itemId: line.itemId, warehouseId: { $in: warehouseIds }, status: 'OPEN',
      qualityStatus: 'AVAILABLE', ...(pinned && dispatchPackingFilter(line)),
      $and: [{ processStatus: { $in: ['AVAILABLE', 'PACKED'] } }],
      ...(lotId && { _id: lotId }),
      $expr: { $gt: ['$onHandQuantity', { $ifNull: ['$reservedQuantity', 0] }] },
    }).select('warehouseId bin qualityStatus processStatus onHandQuantity reservedQuantity')
      .sort({ receivedAt: 1, _id: 1 }).session(session).lean();
    for (const lot of lots) {
      const balance = await InventoryBalance.findOne({
        companyId, lotId: lot._id, warehouseId: lot.warehouseId, bin: lot.bin ?? null,
        itemId: line.itemId, qualityStatus: lot.qualityStatus, processStatus: lot.processStatus, available: { $gt: 0 },
      }).select('available').session(session).lean();
      if (!balance) continue;
      const free = round(Math.min(balance.available, lot.onHandQuantity - (lot.reservedQuantity || 0)));
      const quantity = round(Math.min(remaining, free));
      if (quantity <= 0 || (wholePack && quantity !== lot.onHandQuantity)) continue;
      const changed = await InventoryBalance.updateOne({ _id: balance._id, companyId, available: { $gte: quantity } },
        { $inc: { available: -quantity, reserved: quantity } }, { session });
      if (!changed.matchedCount) throw stockChanged();
      const lotChanged = await InventoryLot.updateOne({ _id: lot._id, companyId, status: 'OPEN',
        $expr: { $gte: [{ $subtract: ['$onHandQuantity', { $ifNull: ['$reservedQuantity', 0] }] }, quantity] },
      }, { $inc: { reservedQuantity: quantity, __v: 1 } }, { session });
      if (!lotChanged.matchedCount) throw stockChanged();
      reservations.push({ balanceId: balance._id, lotId: lot._id, warehouseId: lot.warehouseId, quantity });
      remaining = round(remaining - quantity);
      if (remaining <= 0) break;
    }
    if (reservations.length) line.reservations = reservations;
  }
}

export async function releaseSalesReservations(companyId, lines, session) {
  // A truck can contain hundreds of single-roll lots. Batch the conditional
  // writes in the same transaction rather than doing two round trips per roll.
  const rows = lines.flatMap(line => Array.from(line.reservations || []));
  if (rows.length) {
    const balances = await InventoryBalance.bulkWrite(rows.map(row => ({ updateOne: {
      filter: { _id: row.balanceId, companyId, lotId: row.lotId, reserved: { $gte: row.quantity } },
      update: { $inc: { available: row.quantity, reserved: -row.quantity } },
    } })), { session });
    if (balances.matchedCount !== rows.length) throw stockChanged();
    const lots = await InventoryLot.bulkWrite(rows.map(row => ({ updateOne: {
      filter: { _id: row.lotId, companyId, reservedQuantity: { $gte: row.quantity } },
      update: { $inc: { reservedQuantity: -row.quantity, __v: 1 } },
    } })), { session });
    if (lots.matchedCount !== rows.length) throw stockChanged();
  }
  for (const line of lines) line.reservations = undefined;
}
