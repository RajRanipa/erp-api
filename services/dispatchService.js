import mongoose from 'mongoose';
import DispatchOrder, { DispatchSerialClaim } from '../models/DispatchOrder.js';
import InventoryBalance from '../models/InventoryBalance.js';
import InventorySerial from '../models/InventorySerial.js';
import InventoryLot from '../models/InventoryLot.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemMaster from '../models/ItemMaster.js';
import Membership from '../models/Membership.js';
import Role from '../models/Role.js';
import SalesOrder from '../models/SalesOrder.js';
import Warehouse from '../models/Warehouse.js';
import { AppError } from '../utils/errorHandler.js';
import { formatDisplayName } from '../utils/displayName.js';
import { isValidInventorySerial } from '../utils/serialNumber.js';
import { permissionImplies, resolveAccessContext } from './accessControlService.js';
import { plannedDispatchPacks, postIssueInSession, runTransaction } from './inventoryService.js';
import { dispatchPackingFilter, hasPinnedPacking, isSingleBasePacking,
  matchesBomPackingLot, pinnedPackingId } from './itemPackingOptionService.js';
import { mobilePushConfigured, queueMobileAlert } from './mobilePushService.js';
import { releaseSalesReservations, reserveSalesStock } from './salesStockReservationService.js';
import { registerLegacyLoad, roundQty, salesLineIndex, salesLineProgress } from './salesDispatchProgress.js';

const fail = (message, statusCode = 400, code = 'INVALID_DISPATCH') =>
  new AppError(message, { statusCode, code });
const countedUnits = new Set(['roll', 'rolls', 'bag', 'bags', 'nos', 'piece', 'pieces', 'pcs', 'pc', 'box', 'boxes', 'unit', 'units']);
const needsScan = line => line.serialTracked !== false;

export function validOrderQuantity(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    && Number.isSafeInteger(Math.round(value * 1e6)) && Number(value.toFixed(6)) === value;
}

export function validateOrderLineQuantities(lines) {
  let labels = 0;
  for (const line of lines) {
    const serialized = needsScan(line);
    if ((serialized || countedUnits.has(line.baseUom)) && !Number.isInteger(line.quantity)) {
      throw fail(`Enter a whole quantity for ${line.name || line.sku || 'this item'}`, 400, 'WHOLE_UNIT_QUANTITY_REQUIRED');
    }
    if (serialized) labels += line.quantity;
  }
  if (labels > 1000) throw fail('Use at most 1,000 labels per order', 400, 'ORDER_LABEL_LIMIT');
}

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
      throw fail('Scan the roll barcode or an older ERP QR label');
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
    .map(row => ({ _id: row.userId._id, name: formatDisplayName(row.userId.fullName) }))
    .sort((left, right) => (left.name || '').localeCompare(right.name || ''));
}

export async function createDispatch(actor, input, { session = null, salesOrderId, salesOrderNumber, customerName } = {}) {
  if (!session && mobilePushConfigured()) {
    return runTransaction(tx => createDispatch(actor, input, {
      session: tx, salesOrderId, salesOrderNumber, customerName,
    }));
  }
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
    if (!validOrderQuantity(row?.quantity)) throw fail('Enter a positive quantity for every item');
    return {
      itemId: requireId(row.itemId, 'item'), quantity: row.quantity,
      ...(salesOrderId && { salesLineIndex: row.salesLineIndex }),
      lotNo: text(row.lotNo, 120, 'stock lot', false),
      packingKey: text(row.packingKey, 180, 'packing key', false),
      ...(salesOrderId && hasPinnedPacking(row) && { packingOptionId: row.packingOptionId,
        packingBomId: row.packingBomId, approvedBaseKeys: row.approvedBaseKeys,
        packingOptionRevision: row.packingOptionRevision, choiceCode: row.choiceCode,
        packingItemId: row.packingItemId, baseOnly: row.baseOnly,
        unitsPerPack: row.unitsPerPack, packingLabel: row.packingLabel }),
    };
  });
  const ids = new Set(lines.map(row => row.itemId));
  if (new Set(lines.map(dispatchLineKey)).size !== lines.length
    || lines.some(line => !hasPinnedPacking(line) && lines.some(other => other !== line && other.itemId === line.itemId))) {
    throw fail('Use one line per item and packing option');
  }
  const warehouse = await Warehouse.exists({ companyId, _id: warehouseId, status: 'active' }).session(session);
  const assignee = await resolveAccessContext({ userId: assignedTo, companyId });
  const items = await ItemMaster.find({ companyId, _id: { $in: [...ids] }, status: 'active',
    'capabilities.inventory': true, $or: [{ 'capabilities.sellable': true }, { 'trackingPolicy.serialTracked': true }],
  }).select('sku name baseUom trackingPolicy.serialTracked').session(session).lean();
  if (!warehouse) throw fail('Warehouse is unavailable');
  if (!assignee?.user?.isVerified || assignee.user.status !== 'active'
      || assignee.membership?.status !== 'active' || assignee.role?.status !== 'active'
      || String(assignee.companyId) !== companyId
      || !(assignee.isOwner || permissionImplies(new Set(assignee.permissions), 'dispatch:execute'))) {
    throw fail('Choose an active dispatcher with Dispatch execution permission');
  }
  if (items.length !== ids.size) throw fail('Choose active sellable or serial-tracked stock items');
  const itemById = new Map(items.map(item => [String(item._id), item]));
  const dispatchLines = lines.map(row => {
    const { sku, name, baseUom, trackingPolicy } = itemById.get(row.itemId);
    return { ...row, sku, name, baseUom, serialTracked: trackingPolicy?.serialTracked === true };
  });
  validateOrderLineQuantities(dispatchLines);
  try {
    const [created] = await DispatchOrder.create([{
      _id: clientId, companyId, warehouseId, assignedTo, createdBy: actor.userId,
      reference, vehicleNo, notes, salesOrderId, salesOrderNumber, customerName,
      lines: dispatchLines,
    }], { session });
    await queueMobileAlert('dispatch', created, session);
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

export function listDispatch(actor, office, status, { compact = false } = {}) {
  const filter = orderFilter(actor, office);
  if (['ASSIGNED', 'COMPLETED', 'CANCELLED'].includes(status)) filter.status = status;
  if (office) {
    return DispatchOrder.aggregate([
      { $match: { ...filter, companyId: new mongoose.Types.ObjectId(String(actor.companyId)) } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $limit: 100 },
      { $set: { scanCount: { $size: { $ifNull: ['$scans', []] } } } },
      { $project: compact
        ? { reference: 1, vehicleNo: 1, status: 1, scanCount: 1, 'lines.quantity': 1, 'lines.serialTracked': 1 }
        : { scans: 0, notes: 0, transactionIds: 0 } },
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

function dispatchLineKey(row) {
  return String(row.itemId) + ':' + pinnedPackingId(row);
}

function dispatchLineLotFilter(line) {
  const lotNo = line.lotNo?.trim().toUpperCase();
  const key = line.packingKey?.trim().toUpperCase();
  const packing = hasPinnedPacking(line) ? dispatchPackingFilter(line)
    : key ? { packingKey: key === 'UNPACKED' ? null : key } : {};
  return { itemId: line.itemId, ...(lotNo ? { lotNo } : {}), ...packing };
}

export async function getDispatchLoadDetails(actor, id, office = false) {
  const saved = await getDispatch(actor, id, office);
  const order = saved.toObject();
  if (!order.lines.length) return order;
  const { companyId, warehouseId } = order;
  const products = ItemMaster.find({ companyId, _id: { $in: order.lines.map(line => line.itemId) } })
    .select('name sku attributes baseUom').lean();
  let packing, sale;
  const pickPacksByLine = new Map();
  if (order.status === 'COMPLETED') {
    const transactions = await InventoryTransaction.find({ companyId, _id: { $in: order.transactionIds } })
      .select('entries.allocations.lotId entries.allocations.lotNo entries.allocations.quantity').lean();
    const byTransaction = new Map(transactions.map(row => [String(row._id), row]));
    for (const [index, line] of order.lines.entries()) {
      if (hasPinnedPacking(line)) {
        const posted = byTransaction.get(String(order.transactionIds[index]));
        pickPacksByLine.set(dispatchLineKey(line), posted?.entries.flatMap(entry => entry.allocations.map(
          ({ lotNo, quantity }) => ({ lotNo, quantity }))) || []);
      }
    }
    const lots = transactions.flatMap(row => row.entries.flatMap(entry => entry.allocations.map(allocation => allocation.lotId)));
    packing = InventoryLot.find({ companyId, warehouseId, _id: { $in: lots } }).select('itemId packingLabel').lean();
  } else if (order.status === 'ASSIGNED') {
    sale = order.salesOrderId && await SalesOrder.findOne({
      companyId, _id: order.salesOrderId,
    }).select('lines.reservations lines.itemId lines.packingOptionId lines.packingBomId').lean();
    const heldLots = (sale?.lines || []).flatMap(line => (line.reservations || []).map(row => row.lotId));
    packing = InventoryLot.aggregate([
      { $match: { companyId, warehouseId, status: 'OPEN', qualityStatus: 'AVAILABLE',
        processStatus: { $in: ['AVAILABLE', 'PACKED'] }, onHandQuantity: { $gt: 0 },
        $or: order.lines.map(dispatchLineLotFilter),
      } },
      { $lookup: { from: InventoryBalance.collection.name, localField: '_id', foreignField: 'lotId', as: 'availableBalance',
        pipeline: [{ $match: { companyId, qualityStatus: 'AVAILABLE', available: { $gt: 0 } } }, { $limit: 1 }, { $project: { _id: 1 } }] } },
      { $match: { $or: [{ 'availableBalance.0': { $exists: true } }, { _id: { $in: heldLots } }] } },
      { $group: { _id: { itemId: '$itemId', packingLabel: '$packingLabel' } } },
      { $replaceWith: '$_id' },
    ]);
  } else {
    packing = [];
  }
  const plannedPacks = order.status === 'ASSIGNED' ? Promise.all(order.lines.map(async line => {
    if (hasPinnedPacking(line) && !needsScan(line) && !isSingleBasePacking(line)) {
      const holds = sale?.lines[salesLineIndex(sale.lines, line)]?.reservations;
      pickPacksByLine.set(dispatchLineKey(line), await plannedDispatchPacks(companyId, warehouseId, line, holds));
    }
  })) : null;
  const [items, lots, claimStatus] = await Promise.all([products, packing,
    order.status === 'ASSIGNED' ? inspectDispatchClaims(order, order.scans.map(scan => scan.serialId)) : null, plannedPacks,
  ]);
  const byId = new Map(items.map(item => [String(item._id), item]));
  const packingByItem = new Map();
  for (const lot of lots) {
    const key = String(lot.itemId);
    if (!packingByItem.has(key)) packingByItem.set(key, new Set());
    packingByItem.get(key).add(lot.packingLabel || 'Unpacked');
  }
  return {
    ...order,
    conflictingSerials: claimStatus ? order.scans.filter(scan => claimStatus.blocked.has(String(scan.serialId))).map(scan => scan.serialNo) : [],
    lines: order.lines.map(line => ({ ...line, product: byId.get(String(line.itemId)) || null,
      ...(pickPacksByLine.has(dispatchLineKey(line)) && { pickPacks: pickPacksByLine.get(dispatchLineKey(line)) }),
      packingLabels: hasPinnedPacking(line) ? [line.packingLabel] : [...(packingByItem.get(String(line.itemId)) || [])].sort(),
    })),
  };
}

const requireOpen = order => {
  if (order.status !== 'ASSIGNED') throw fail('Dispatch order is closed', 409, 'DISPATCH_CLOSED');
};

const serialAlreadyReserved = () => fail('This label is already scanned on another open dispatch. Remove it from the incorrect order before trying again.', 409, 'SERIAL_RESERVED_ON_OTHER_DISPATCH');
const serialAlreadyDispatched = () => fail('This label has already been dispatched.', 409, 'SERIAL_ALREADY_DISPATCHED');

async function inspectDispatchClaims(order, serialIds, session = null) {
  const blocked = new Map();
  if (!serialIds.length) return { blocked, unclaimed: [] };

  const { companyId } = order;
  const claims = await DispatchSerialClaim.find({ companyId, _id: { $in: serialIds } }).session(session).lean();
  const byId = new Map(claims.map(claim => [String(claim._id), claim]));
  for (const claim of claims) {
    if (claim.state !== 'RESERVED') blocked.set(String(claim._id), serialAlreadyDispatched);
    else if (String(claim.orderId) !== String(order._id)) blocked.set(String(claim._id), serialAlreadyReserved);
  }

  const unclaimed = serialIds.filter(id => !byId.has(String(id)));
  if (unclaimed.length) {
    // Keep scans saved by older versions protected without choosing a winner
    // for pre-existing duplicates. Only a person loading the truck can do that.
    const elsewhere = await DispatchOrder.distinct('scans.serialId', {
      companyId, status: 'ASSIGNED', _id: { $ne: order._id }, 'scans.serialId': { $in: unclaimed },
    }).session(session);
    const scannedElsewhere = new Set(elsewhere.map(String));
    for (const id of unclaimed) if (scannedElsewhere.has(String(id))) blocked.set(String(id), serialAlreadyReserved);
  }
  return { blocked, unclaimed };
}

async function reserveDispatchSerials(order, serialIds, session) {
  const { blocked, unclaimed } = await inspectDispatchClaims(order, serialIds, session);
  if (blocked.size) throw blocked.values().next().value();
  if (unclaimed.length) {
    await DispatchSerialClaim.insertMany(unclaimed.map(_id => ({
      _id, companyId: order.companyId, orderId: order._id, state: 'RESERVED',
    })), { session });
  }
}

const reservationsOf = order => ({ companyId: order.companyId, orderId: order._id, state: 'RESERVED' });

const scanResult = (order, added, summary) => summary ? {
  added,
  scanned: order.scans.length,
  required: order.lines.filter(needsScan).reduce((sum, line) => sum + line.quantity, 0),
} : order;

export async function captureScan(actor, id, code, { summary = false } = {}) {
  const serialNo = serialFromScan(code);
  try {
    return await mongoose.connection.transaction(async session => {
      const order = await getDispatch(actor, id, false, session);
      requireOpen(order);
      const previous = order.scans.find(row => row.serialNo === serialNo);
      if (previous) {
        await reserveDispatchSerials(order, [previous.serialId], session);
        return scanResult(order, false, summary);
      }
      // Write the serial's version as part of the reservation so that a
      // simultaneous barcode quality rejection cannot race the scan.
      const serial = await InventorySerial.findOneAndUpdate({ companyId: actor.companyId, serialNo,
        qualityStatus: 'ACCEPTED', state: 'AVAILABLE' }, { $inc: { __v: 1 } }, { session, timestamps: false }).lean();
      if (!serial) {
        const sold = await InventorySerial.exists({ companyId: actor.companyId, serialNo, state: 'SOLD' }).session(session);
        if (sold && await DispatchSerialClaim.exists({ _id: sold._id, companyId: actor.companyId,
          state: { $ne: 'RESERVED' } }).session(session)) throw serialAlreadyDispatched();
        throw fail('Accepted product serial was not found in this company', 404, 'DISPATCH_SERIAL_NOT_FOUND');
      }
      if (order.salesOrderId && String(serial.warehouseId) !== String(order.warehouseId)) {
        throw fail('This label belongs to another warehouse.', 409, 'WRONG_DISPATCH_PACKING');
      }
      const item = String(serial.itemId);
      const candidates = order.lines.filter(row => String(row.itemId) === item && needsScan(row));
      let line = candidates[0];
      if (line && hasPinnedPacking(line)) {
        const lot = await InventoryLot.findOne({ companyId: order.companyId, warehouseId: order.warehouseId,
          _id: serial.lotId, status: 'OPEN', qualityStatus: 'AVAILABLE', onHandQuantity: { $gt: 0 },
          processStatus: { $in: ['AVAILABLE', 'PACKED'] }, $or: candidates.map(dispatchLineLotFilter),
        }).select('packingKey lotNo packagingComponents processStatus sourceType').session(session).lean();
        // Only genuine single-roll base receipts can pass the lot filter without an OPT key.
        line = null;
        if (lot && String(serial.warehouseId) === String(order.warehouseId)) {
          const eligible = candidates.filter(row => !row.lotNo || row.lotNo.toUpperCase() === lot.lotNo);
          line = eligible.find(row => row.packingBomId
            ? matchesBomPackingLot(row, lot)
            : row.packingKey === lot.packingKey);
          if (!line && lot.packingKey?.startsWith('PACK-')) {
            const bagIds = new Set(lot.packagingComponents.filter(component => component.quantity === 1)
              .map(component => String(component.itemId)));
            const matches = eligible.filter(row => !row.packingBomId && isSingleBasePacking(row)
              && (!row.packingItemId || bagIds.has(String(row.packingItemId))));
            const open = matches.filter(row => order.scans.filter(scan => dispatchLineKey(scan) === dispatchLineKey(row)).length < row.quantity);
            line = open.find(row => row.packingItemId) || open[0] || matches[0];
          }
        }
        if (!line) throw fail('This label belongs to another warehouse or packing choice.', 409, 'WRONG_DISPATCH_PACKING');
      }
      if (!line) throw fail('This label is not required for the order', 409, 'WRONG_DISPATCH_ITEM');
      if (order.scans.filter(row => dispatchLineKey(row) === dispatchLineKey(line)).length >= line.quantity) {
        throw fail('The required quantity of this product is already scanned', 409, 'DISPATCH_LINE_FULL');
      }
      await reserveDispatchSerials(order, [serial._id], session);
      order.scans.push({ serialId: serial._id, serialNo, itemId: serial.itemId,
        packingOptionId: line.packingOptionId, packingBomId: line.packingBomId, scannedBy: actor.userId });
      await order.save({ session });
      return scanResult(order, true, summary);
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const order = await getDispatch(actor, id, false);
    requireOpen(order);
    const previous = order.scans.find(row => row.serialNo === serialNo);
    if (previous && await DispatchSerialClaim.exists({ ...reservationsOf(order), _id: previous.serialId })) {
      return scanResult(order, false, summary);
    }
    throw serialAlreadyReserved();
  }
}

export function removeDispatchScan(actor, id, code) {
  const serialNo = serialFromScan(code);
  return mongoose.connection.transaction(async session => {
    const order = await getDispatch(actor, id, false, session);
    requireOpen(order);
    const scan = order.scans.find(row => row.serialNo === serialNo);
    if (!scan) return order;
    await DispatchSerialClaim.deleteOne({ ...reservationsOf(order), _id: scan.serialId }, { session });
    order.scans = order.scans.filter(row => row.serialNo !== serialNo);
    await order.save({ session });
    return order;
  });
}

export function dispatchIsFullyScanned(lines, scans) {
  const required = lines.filter(needsScan);
  const counts = new Map();
  const serials = new Set();
  for (const scan of scans) {
    if (serials.has(scan.serialNo)) return false;
    serials.add(scan.serialNo);
    const item = dispatchLineKey(scan);
    counts.set(item, (counts.get(item) || 0) + 1);
  }
  return lines.length > 0 && counts.size === required.length
    && required.every(line => counts.get(dispatchLineKey(line)) === line.quantity);
}

async function linkedSale(order, session) {
  if (!order.salesOrderId) return null;
  const sale = await SalesOrder.findOne({ _id: order.salesOrderId, companyId: order.companyId, cancelledAt: null,
    $or: [{ dispatchOrderId: order._id }, { dispatchOrderIds: order._id }],
  }).session(session);
  if (!sale) throw fail('The originating sales order is missing or no longer linked to this truck.', 409, 'SALES_ORDER_DISPATCH_MISSING');
  registerLegacyLoad(sale, order);
  return sale;
}

function closeTruckLine(sale, row, completed) {
  const line = sale.lines[salesLineIndex(sale.lines, row)];
  if (!(line.assignedQuantity >= row.quantity) || (completed && salesLineProgress(line).remainingQuantity < row.quantity)) {
    throw fail('Truck quantities do not match the remaining sales order. No stock was issued.', 409, 'SALES_DISPATCH_QUANTITY_EXCEEDED');
  }
  line.assignedQuantity = roundQty(line.assignedQuantity - row.quantity);
  if (completed) line.dispatchedQuantity = roundQty((line.dispatchedQuantity || 0) + row.quantity);
  return line;
}

async function releaseTruckHolds(companyId, salesLine, loadLine, warehouseId, serialLots, session) {
  const holds = (salesLine.reservations || []).map(entry => entry.toObject());
  if (!holds.length) return null;
  const local = holds.filter(entry => String(entry.warehouseId) === String(warehouseId));
  const kept = holds.filter(entry => String(entry.warehouseId) !== String(warehouseId));
  const released = [];
  const wholePacks = !needsScan(loadLine) && hasPinnedPacking(loadLine) && !isSingleBasePacking(loadLine);
  let toRelease = loadLine.quantity;
  // Free exactly the scanned lots first; a single lot may contain many labels.
  for (const entry of local) {
    const key = String(entry.lotId);
    const count = Math.min(entry.quantity, serialLots.get(key) || 0);
    if (!count) continue;
    released.push({ ...entry, quantity: count });
    entry.quantity = roundQty(entry.quantity - count);
    serialLots.set(key, roundQty(serialLots.get(key) - count));
    toRelease = roundQty(toRelease - count);
  }
  for (const entry of local) {
    // The whole-pack allocator may need a non-FIFO combination of sizes.
    // Make this order's local packs available to it and re-hold the residual.
    const count = wholePacks ? entry.quantity : Math.min(entry.quantity, Math.max(0, toRelease));
    if (count) released.push({ ...entry, quantity: count });
    if (count < entry.quantity) kept.push({ ...entry, quantity: roundQty(entry.quantity - count) });
    toRelease = roundQty(toRelease - count);
  }
  // Production can reserve newly finished stock in another warehouse after
  // this truck was assigned. Never leave a fully shipped sale holding stock.
  const finalHolds = [];
  let excess = Math.max(0, roundQty(kept.reduce((sum, entry) => sum + entry.quantity, 0)
    - salesLineProgress(salesLine).remainingQuantity));
  for (const entry of kept) {
    const count = Math.min(excess, entry.quantity);
    if (count) released.push({ ...entry, quantity: count });
    if (count < entry.quantity) finalHolds.push({ ...entry, quantity: roundQty(entry.quantity - count) });
    excess = roundQty(excess - count);
  }
  await releaseSalesReservations(companyId, [{ reservations: released }], session);
  salesLine.reservations = finalHolds.length ? finalHolds : undefined;
  if (!wholePacks || toRelease >= 0) return null;
  return { ...salesLine.toObject(), quantity: -toRelease, dispatchedQuantity: 0, reservations: [] };
}

export async function completeDispatch(actor, id, { confirmUnserialized = false } = {}) {
  try {
    return await runTransaction(async session => {
      const order = await getDispatch(actor, id, false, session);
      if (order.status === 'COMPLETED') return order;
      requireOpen(order);
      if (!dispatchIsFullyScanned(order.lines, order.scans)) {
        throw fail('Scan the full required quantity for each labelled item', 409, 'DISPATCH_INCOMPLETE');
      }
      if (order.lines.some(line => !needsScan(line)) && confirmUnserialized !== true) {
        throw fail('Confirm the loaded quantities for items without labels', 409, 'DISPATCH_QUANTITIES_UNCONFIRMED');
      }
      const serialCount = await InventorySerial.countDocuments({
        _id: { $in: order.scans.map(scan => scan.serialId) }, companyId: actor.companyId,
        qualityStatus: 'ACCEPTED', state: 'AVAILABLE',
      }).session(session);
      if (serialCount !== order.scans.length) {
        throw fail('A scanned serial is no longer available. Review the loaded labels.', 409, 'DISPATCH_SERIAL_UNAVAILABLE');
      }
      await reserveDispatchSerials(order, order.scans.map(scan => scan.serialId), session);
      const transactions = [];
      const sale = await linkedSale(order, session);
      const serials = sale && order.scans.length ? await InventorySerial.find({ companyId: actor.companyId,
        _id: { $in: order.scans.map(scan => scan.serialId) } }).select('lotId').session(session).lean() : [];
      const lotBySerial = new Map(serials.map(entry => [String(entry._id), String(entry.lotId)]));
      for (const line of order.lines) {
        const needsPinnedPacking = hasPinnedPacking(line);
        const serialIds = needsScan(line) ? order.scans.filter(scan => dispatchLineKey(scan) === dispatchLineKey(line)).map(scan => scan.serialId) : null;
        const serialLots = new Map();
        for (const serialId of serialIds || []) {
          const key = lotBySerial.get(String(serialId));
          serialLots.set(key, (serialLots.get(key) || 0) + 1);
        }
        const salesLine = sale && closeTruckLine(sale, line, true);
        const rehold = salesLine && await releaseTruckHolds(actor.companyId, salesLine, line, order.warehouseId, serialLots, session);
        const result = await postIssueInSession(actor.companyId, actor.userId, {
          itemId: line.itemId, warehouseId: order.warehouseId, quantity: line.quantity,
          ...(line.lotNo ? { lotNo: line.lotNo } : {}),
          ...(!hasPinnedPacking(line) && line.packingKey ? { packingKey: line.packingKey } : {}),
          referenceType: 'DISPATCH_ORDER', referenceId: String(order._id),
          idempotencyKey: `dispatch:${order._id}:${line.itemId}` + (hasPinnedPacking(line) ? ':' + pinnedPackingId(line) : ''),
        }, session, needsPinnedPacking || (sale && serialIds) ? {
          packingFilter: needsPinnedPacking ? dispatchPackingFilter(line) : undefined,
          wholePacks: needsPinnedPacking && !isSingleBasePacking(line),
          serialIds,
        } : undefined);
        transactions.push(result.transaction._id);
        if (rehold) {
          await reserveSalesStock(actor.companyId, [rehold], session, { warehouseId: order.warehouseId });
          if (roundQty(rehold.reservations.reduce((sum, row) => sum + row.quantity, 0)) !== rehold.quantity) {
            throw fail('This truck would break the stock reservation for the remaining packs.', 409, 'SALES_RESERVATION_CONFLICT');
          }
          salesLine.reservations = [...(salesLine.reservations || []), ...rehold.reservations];
        }
      }
      order.transactionIds = transactions;
      order.status = 'COMPLETED';
      order.completedBy = actor.userId;
      order.completedAt = new Date();
      await DispatchSerialClaim.updateMany(reservationsOf(order), { $set: { state: 'DISPATCHED' } }, { session });
      await order.save({ session });
      if (sale) await sale.save({ session });
      return order;
    });
  } catch (error) {
    if (error?.code === 11000) {
      const order = await getDispatch(actor, id, false);
      if (order.status === 'COMPLETED') return order;
      throw serialAlreadyReserved();
    }
    throw error;
  }
}

export function cancelDispatch(actor, id) {
  return mongoose.connection.transaction(async session => {
    const order = await getDispatch(actor, id, true, session);
    requireOpen(order);
    const sale = await linkedSale(order, session);
    await DispatchSerialClaim.deleteMany(reservationsOf(order), { session });
    order.status = 'CANCELLED';
    await order.save({ session });
    if (sale) {
      for (const line of order.lines) closeTruckLine(sale, line, false);
      sale.hasAssignableQuantity = true;
      if (String(sale.dispatchOrderId) === String(order._id)) {
        const latest = await DispatchOrder.findOne({ companyId: actor.companyId, salesOrderId: order.salesOrderId,
          status: { $ne: 'CANCELLED' } }).sort({ createdAt: -1, _id: -1 }).select('_id').session(session).lean();
        sale.dispatchOrderId = latest?._id || null;
      }
      await sale.save({ session });
    }
    return order;
  });
}
