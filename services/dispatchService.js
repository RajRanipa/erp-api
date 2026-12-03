import mongoose from 'mongoose';
import DispatchOrder, { DispatchSerialClaim } from '../models/DispatchOrder.js';
import InventorySerial from '../models/InventorySerial.js';
import InventoryLot from '../models/InventoryLot.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemMaster from '../models/ItemMaster.js';
import Membership from '../models/Membership.js';
import Role from '../models/Role.js';
import SalesOrder from '../models/SalesOrder.js';
import Warehouse from '../models/Warehouse.js';
import { AppError } from '../utils/errorHandler.js';
import { isValidInventorySerial } from '../utils/serialNumber.js';
import { permissionImplies, resolveAccessContext } from './accessControlService.js';
import { postIssueInSession, runTransaction } from './inventoryService.js';

const fail = (message, statusCode = 400, code = 'INVALID_DISPATCH') =>
  new AppError(message, { statusCode, code });

const requireId = (value, field) => {
  if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) {
    throw fail(`Invalid ${field}`);
  }
  return value.toLowerCase();
};

function text(value, max, field, required = true) {
  const result = typeof value === 'string' ? value.trim() : '';
  if ((required && !result) || result.length > max) throw fail(`Invalid ${field}`);
  return result;
}

export function serialFromScan(code) {
  const raw = text(code, 250, 'serial');
  let serialNo = raw;
  if (!/^\d+$/.test(raw)) {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw Error();
      serialNo = /^\/trace\/(\d{16})\/?$/.exec(url.pathname)?.[1];
    } catch {
      throw fail('Scan an ERP trace QR code or a product-serial barcode');
    }
  }
  if (!serialNo || !isValidInventorySerial(serialNo)) throw fail('Invalid product serial number');
  return serialNo;
}

export async function dispatchAssignees(companyId) {
  const eligible = await Role.find({ companyId, status: 'active', $or: [
    { isOwner: true }, { permissions: { $in: ['dispatch:execute', 'dispatch:full'] } },
  ] }).distinct('_id');
  const rows = await Membership.find({ companyId, status: 'active', roleId: { $in: eligible } })
    .select('userId').populate({ path: 'userId', select: 'fullName', match: { status: 'active', isVerified: true } }).lean();
  return rows.filter(row => row.userId)
    .map(row => ({ _id: row.userId._id, name: row.userId.fullName }))
    .sort((left, right) => (left.name || '').localeCompare(right.name || ''));
}

export async function createDispatch(actor, input, { session = null, salesOrderId } = {}) {
  const companyId = actor.companyId;
  const warehouseId = requireId(input.warehouseId, 'warehouse');
  const assignedTo = requireId(input.assignedTo, 'dispatcher');
  const clientId = requireId(input.clientId, 'request identifier');
  const reference = text(input.reference, 100, 'office reference');
  const vehicleNo = text(input.vehicleNo, 32, 'vehicle number').toUpperCase();
  const notes = text(input.notes, 500, 'notes', false);
  const prior = await DispatchOrder.findOne({ companyId, _id: clientId, createdBy: actor.userId }).session(session).lean();
  if (prior && String(prior.salesOrderId || '') === String(salesOrderId || '')) return prior;
  if (prior) throw fail('Dispatch request identifier is already used', 409, 'DISPATCH_CONFLICT');
  if (!Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > 30) {
    throw fail('Enter between 1 and 30 unique item lines');
  }
  const lines = input.lines.map(row => {
    if (!row || !Number.isSafeInteger(row.quantity) || row.quantity < 1) throw fail('Enter whole roll quantities');
    return {
      itemId: requireId(row.itemId, 'item'), quantity: row.quantity,
      lotNo: text(row.lotNo, 120, 'stock lot', false),
      packingKey: text(row.packingKey, 180, 'packing key', false),
    };
  });
  const ids = new Set(lines.map(row => row.itemId));
  if (ids.size !== lines.length || lines.reduce((sum, row) => sum + row.quantity, 0) > 1000) {
    throw fail('Use one line per item and at most 1000 labels per order');
  }
  const warehouse = await Warehouse.exists({ companyId, _id: warehouseId, status: 'active' }).session(session);
  const assignee = await resolveAccessContext({ userId: assignedTo, companyId });
  const items = await ItemMaster.find({ companyId, _id: { $in: [...ids] }, status: 'active',
      'trackingPolicy.serialTracked': true, 'capabilities.inventory': true })
      .select('sku name').session(session).lean();
  if (!warehouse) throw fail('Warehouse is unavailable');
  if (!assignee?.user?.isVerified || assignee.user.status !== 'active'
      || assignee.membership?.status !== 'active' || assignee.role?.status !== 'active'
      || String(assignee.companyId) !== companyId
      || !(assignee.isOwner || permissionImplies(new Set(assignee.permissions), 'dispatch:execute'))) {
    throw fail('Choose an active dispatcher with Dispatch execution permission');
  }
  if (items.length !== ids.size) throw fail('All lines must use active serial-tracked items');
  const itemById = new Map(items.map(item => [String(item._id), item]));
  try {
    const [created] = await DispatchOrder.create([{
      _id: clientId, companyId, warehouseId, assignedTo, createdBy: actor.userId,
      reference, vehicleNo, notes, salesOrderId,
      lines: lines.map(row => ({ ...row, sku: itemById.get(row.itemId).sku, name: itemById.get(row.itemId).name })),
    }], { session });
    return created;
  } catch (error) {
    if (error?.code !== 11000 || session) throw error;
    const existing = await DispatchOrder.findOne({ companyId, _id: clientId, createdBy: actor.userId, salesOrderId: null }).lean();
    if (existing) return existing;
    throw fail('Dispatch request identifier is already used', 409, 'DISPATCH_CONFLICT');
  }
}

const orderFilter = (actor, office) => ({
  companyId: actor.companyId, ...(office ? {} : { assignedTo: actor.userId }),
});

export function listDispatch(actor, office, status) {
  const filter = orderFilter(actor, office);
  if (['ASSIGNED', 'COMPLETED', 'CANCELLED'].includes(status)) filter.status = status;
  if (office) {
    return DispatchOrder.aggregate([
      { $match: { ...filter, companyId: new mongoose.Types.ObjectId(String(actor.companyId)) } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $limit: 100 },
      { $set: { scanCount: { $size: { $ifNull: ['$scans', []] } } } },
      { $project: { scans: 0, notes: 0, transactionIds: 0 } },
    ]);
  }
  return DispatchOrder.find(filter).select('-scans -notes -transactionIds')
    .sort({ createdAt: -1, _id: -1 }).limit(100).lean();
}

export async function getDispatch(actor, id, office, session) {
  const filter = { ...orderFilter(actor, office), _id: requireId(id, 'order') };
  const order = await DispatchOrder.findOne(filter).session(session || null);
  if (!order) throw fail('Dispatch order was not found', 404, 'DISPATCH_NOT_FOUND');
  return order;
}

export async function getDispatchLoadDetails(actor, id, office = false) {
  const saved = await getDispatch(actor, id, office);
  const order = saved.toObject();
  if (!order.lines.length) return order;
  const { companyId, warehouseId } = order;
  const products = ItemMaster.find({ companyId, _id: { $in: order.lines.map(line => line.itemId) } })
    .select('name sku attributes baseUom').lean();
  let packing;
  if (order.status === 'COMPLETED') {
    const transactions = await InventoryTransaction.find({ companyId, _id: { $in: order.transactionIds } })
      .select('entries.allocations.lotId').lean();
    const lots = transactions.flatMap(row => row.entries.flatMap(entry => entry.allocations.map(allocation => allocation.lotId)));
    packing = InventoryLot.find({ companyId, warehouseId, _id: { $in: lots } }).select('itemId packingLabel').lean();
  } else if (order.status === 'ASSIGNED') {
    packing = InventoryLot.aggregate([
      { $match: { companyId, warehouseId, status: 'OPEN', qualityStatus: 'AVAILABLE',
        processStatus: { $in: ['AVAILABLE', 'PACKED'] }, onHandQuantity: { $gt: 0 },
        $or: order.lines.map(line => {
          const key = line.packingKey?.trim().toUpperCase();
          return { itemId: line.itemId, ...(line.lotNo ? { lotNo: line.lotNo.trim().toUpperCase() } : {}),
            ...(key ? { packingKey: key === 'UNPACKED' ? null : key } : {}) };
        }),
      } },
      { $group: { _id: { itemId: '$itemId', packingLabel: '$packingLabel' } } },
      { $replaceWith: '$_id' },
    ]);
  } else {
    packing = [];
  }
  const [items, lots] = await Promise.all([products, packing]);
  const byId = new Map(items.map(item => [String(item._id), item]));
  const packingByItem = new Map();
  for (const lot of lots) {
    const key = String(lot.itemId);
    if (!packingByItem.has(key)) packingByItem.set(key, new Set());
    packingByItem.get(key).add(lot.packingLabel || 'Unpacked');
  }
  return {
    ...order,
    lines: order.lines.map(line => ({ ...line, product: byId.get(String(line.itemId)) || null,
      packingLabels: [...(packingByItem.get(String(line.itemId)) || [])].sort(),
    })),
  };
}

const requireOpen = order => {
  if (order.status !== 'ASSIGNED') throw fail('Dispatch order is closed', 409, 'DISPATCH_CLOSED');
};

export function captureScan(actor, id, code, { summary = false } = {}) {
  const serialNo = serialFromScan(code);
  return mongoose.connection.transaction(async session => {
    const order = await getDispatch(actor, id, false, session);
    requireOpen(order);
    const result = added => summary ? {
      added,
      scanned: order.scans.length,
      required: order.lines.reduce((sum, line) => sum + line.quantity, 0),
    } : order;
    if (order.scans.some(row => row.serialNo === serialNo)) return result(false);
    const serial = await InventorySerial.findOne({ companyId: actor.companyId, serialNo,
      qualityStatus: 'ACCEPTED', state: 'AVAILABLE' }).session(session).lean();
    if (!serial) throw fail('Accepted product serial was not found in this company', 404, 'DISPATCH_SERIAL_NOT_FOUND');
    if (await DispatchSerialClaim.exists({ _id: serial._id }).session(session)) {
      throw fail('This serial has already been dispatched', 409, 'SERIAL_ALREADY_DISPATCHED');
    }
    const item = String(serial.itemId);
    const line = order.lines.find(row => String(row.itemId) === item);
    if (!line) throw fail('This product is not on the order', 409, 'WRONG_DISPATCH_ITEM');
    if (order.scans.filter(row => String(row.itemId) === item).length >= line.quantity) {
      throw fail('The required quantity of this product is already scanned', 409, 'DISPATCH_LINE_FULL');
    }
    order.scans.push({ serialId: serial._id, serialNo, itemId: serial.itemId, scannedBy: actor.userId });
    await order.save({ session });
    return result(true);
  });
}

export function removeDispatchScan(actor, id, code) {
  const serialNo = serialFromScan(code);
  return mongoose.connection.transaction(async session => {
    const order = await getDispatch(actor, id, false, session);
    requireOpen(order);
    order.scans = order.scans.filter(row => row.serialNo !== serialNo);
    await order.save({ session });
    return order;
  });
}

export function dispatchIsFullyScanned(lines, scans) {
  const counts = new Map();
  const serials = new Set();
  for (const scan of scans) {
    if (serials.has(scan.serialNo)) return false;
    serials.add(scan.serialNo);
    const item = String(scan.itemId);
    counts.set(item, (counts.get(item) || 0) + 1);
  }
  return lines.length > 0 && counts.size === lines.length
    && lines.every(line => counts.get(String(line.itemId)) === line.quantity);
}

export async function completeDispatch(actor, id) {
  try {
    return await runTransaction(async session => {
      const order = await getDispatch(actor, id, false, session);
      if (order.status === 'COMPLETED') return order;
      requireOpen(order);
      if (!dispatchIsFullyScanned(order.lines, order.scans)) {
        throw fail('Scan the full required quantity for every item', 409, 'DISPATCH_INCOMPLETE');
      }
      const serialCount = await InventorySerial.countDocuments({
        _id: { $in: order.scans.map(scan => scan.serialId) }, companyId: actor.companyId,
        qualityStatus: 'ACCEPTED', state: 'AVAILABLE',
      }).session(session);
      if (serialCount !== order.scans.length) {
        throw fail('A scanned serial is no longer available. Review the loaded labels.', 409, 'DISPATCH_SERIAL_UNAVAILABLE');
      }
      await DispatchSerialClaim.insertMany(order.scans.map(scan => ({
        _id: scan.serialId, companyId: actor.companyId, orderId: order._id,
      })), { session });
      const transactions = [];
      for (const line of order.lines) {
        const result = await postIssueInSession(actor.companyId, actor.userId, {
          itemId: line.itemId, warehouseId: order.warehouseId, quantity: line.quantity,
          ...(line.lotNo ? { lotNo: line.lotNo } : {}),
          ...(line.packingKey ? { packingKey: line.packingKey } : {}),
          referenceType: 'DISPATCH_ORDER', referenceId: String(order._id),
          idempotencyKey: `dispatch:${order._id}:${line.itemId}`,
        }, session);
        transactions.push(result.transaction._id);
      }
      order.transactionIds = transactions;
      order.status = 'COMPLETED';
      order.completedBy = actor.userId;
      order.completedAt = new Date();
      await order.save({ session });
      return order;
    });
  } catch (error) {
    if (error?.code === 11000) {
      const order = await getDispatch(actor, id, false);
      if (order.status === 'COMPLETED') return order;
      throw fail('One or more scanned labels are already dispatched', 409, 'SERIAL_ALREADY_DISPATCHED');
    }
    throw error;
  }
}

export function cancelDispatch(actor, id) {
  return mongoose.connection.transaction(async session => {
    const order = await getDispatch(actor, id, true, session);
    requireOpen(order);
    order.status = 'CANCELLED';
    await order.save({ session });
    if (order.salesOrderId) {
      await SalesOrder.updateOne({ _id: order.salesOrderId, companyId: actor.companyId, dispatchOrderId: order._id },
        { $set: { dispatchOrderId: null } }, { session });
    }
    return order;
  });
}
