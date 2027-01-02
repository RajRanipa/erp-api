import { AppError } from '../utils/errorHandler.js';
import { pinnedPackingId } from './itemPackingOptionService.js';

export const roundQty = value => Number(value.toFixed(6));
export const awaitingDispatchFilter = { cancelledAt: null, $or: [
  { hasAssignableQuantity: true }, { hasAssignableQuantity: { $exists: false }, dispatchOrderId: null },
] };

export function salesLineProgress(line) {
  const assignedQuantity = line.assignedQuantity || 0;
  const dispatchedQuantity = line.dispatchedQuantity || 0;
  const remainingQuantity = roundQty(line.quantity - dispatchedQuantity);
  return { assignedQuantity, dispatchedQuantity, remainingQuantity,
    assignableQuantity: roundQty(remainingQuantity - assignedQuantity) };
}

// Legacy trucks predate line indices. The combination below was already
// required to be unique on the originating sales order.
export function salesLineIndex(lines, loadLine) {
  const matches = line => line && String(line.itemId) === String(loadLine.itemId)
    && pinnedPackingId(line) === pinnedPackingId(loadLine);
  const i = loadLine.salesLineIndex ?? lines.findIndex(matches);
  if (!matches(lines[i])) throw new AppError('Dispatch line no longer matches its sales order.', {
    statusCode: 409, code: 'SALES_DISPATCH_LINE_MISMATCH',
  });
  return i;
}

export function registerLegacyLoad(order, load) {
  if (order.hasAssignableQuantity != null || !order.dispatchOrderId) return;
  if (!load || String(order.dispatchOrderId) !== String(load._id)) {
    throw new AppError('The original dispatch is unavailable. Review this sales order before assigning another truck.',
      { statusCode: 409, code: 'SALES_ORDER_DISPATCH_MISSING' });
  }
  if (load.status !== 'CANCELLED') {
    for (const row of load.lines) {
      const line = order.lines[salesLineIndex(order.lines, row)];
      line[load.status === 'COMPLETED' ? 'dispatchedQuantity' : 'assignedQuantity'] = row.quantity;
    }
  }
  order.dispatchOrderIds = [load._id];
  order.hasAssignableQuantity = order.lines.some(line => salesLineProgress(line).assignableQuantity > 0);
}
