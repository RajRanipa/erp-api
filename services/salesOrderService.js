import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { DateTime } from 'luxon';
import DispatchOrder from '../models/DispatchOrder.js';
import DocumentSequence from '../models/DocumentSequence.js';
import ItemClass from '../models/ItemClass.js';
import ItemMaster from '../models/ItemMaster.js';
import Party from '../models/Party.js';
import SalesOrder from '../models/SalesOrder.js';
import { formatShotName } from '../utils/displayName.js';
import { AppError } from '../utils/errorHandler.js';
import { createDispatch, validOrderQuantity, validateOrderLineQuantities } from './dispatchService.js';
import { stockItemFilters } from './inventoryService.js';
import { approvedPackingKey, blanketBaseReceiptKey, pinnedPackingId, resolvePackingOption,
  salesPackingLabel, salesPackingOptions } from './itemPackingOptionService.js';
import { queueMobileAlert } from './mobilePushService.js';
import { assessSalesFulfillment } from './salesFulfillmentService.js';
import { releaseSalesReservations, reserveSalesStock } from './salesStockReservationService.js';
import { queueBoardWorkAlert } from './boardNotifications.js';
import { awaitingDispatchFilter, registerLegacyLoad, roundQty, salesLineIndex, salesLineProgress } from './salesDispatchProgress.js';

const fail = (message, statusCode = 400, code = 'INVALID_SALES_ORDER') => new AppError(message, { statusCode, code });
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const customerFilter = {
  roles: 'CUSTOMER',
  $or: [{ status: 'active' }, { status: 'inactive', lifecycleStage: 'ONBOARDING' }],
};
const eligibleItems = { status: 'active', 'capabilities.sellable': true, 'capabilities.inventory': true };
const itemDetails = 'name sku baseUom attributes trackingPolicy.serialTracked';
const customerFields = 'name code roles status lifecycleStage addresses';

const id = (value, label) => {
  if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) throw fail(`Invalid ${label}.`);
  return value.toLowerCase();
};

function text(value, limit, label) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || value.trim().length > limit) throw fail(`Enter a valid ${label} (up to ${limit} characters).`);
  return value.trim();
}

export function customerReady(customer, needsSetup) {
  if (customer?.status !== 'active' || !customer.roles?.includes('CUSTOMER')) return false;
  if (!needsSetup && customer.lifecycleStage !== 'ONBOARDING') return true;
  if (customer.lifecycleStage !== 'ACTIVE') return false;
  const { primaryAddress, additionalAddresses = [] } = customer.addresses || {};
  return [primaryAddress, ...additionalAddresses.filter(address => address.purposes?.includes('shipping'))]
    .some(address => address?.isActive !== false && address?.line1?.trim() && address.city?.trim());
}

export function findSalesCustomers(actor, search) {
  const q = text(search, 100, 'customer search');
  const terms = q.split(/\s+/).filter(Boolean).slice(0, 10);
  const query = terms.length ? { $and: terms.map(term => {
    const match = new RegExp(escapeRegex(term), 'i');
    return { $or: [{ name: match }, { legalName: match }, { code: match }] };
  }) } : {};
  return Party.find({ companyId: actor.companyId, ...customerFilter, ...query }).select('name code status lifecycleStage').sort({ name: 1, _id: 1 }).limit(40).lean();
}

export async function findSalesItems(actor, search, { includeUnserialized = true } = {}) {
  const { companyId } = actor;
  const stockFilter = stockItemFilters({ search: text(search, 150, 'item search') });
  const finishedGoods = await ItemClass.findOne({ companyId, code: 'FINISHED_GOOD' }).select('_id').lean();
  if (!finishedGoods) return [];
  const query = {
    companyId, ...eligibleItems,
    itemClassId: finishedGoods._id,
    ...(!includeUnserialized && { 'trackingPolicy.serialTracked': true }),
    ...stockFilter,
  };
  const items = await ItemMaster.find(query).select(`${itemDetails} familyId`)
    .sort({ name: 1, sku: 1, _id: 1 }).limit(40)
    .populate({ path: 'familyId', select: 'code name', match: { companyId } }).lean();
  if (!items.length) return [];
  const packingByItem = await salesPackingOptions(companyId, items);
  return items.map(item => {
    const packingOptions = packingByItem.get(String(item._id));
    return { ...item, name: formatShotName(item.name, item.familyId?.code),
      serialTracked: item.trackingPolicy?.serialTracked === true,
      ...(packingOptions?.length === 0 && { packingSetupRequired: true }),
      packingOptions: (packingOptions || []).map(({ approvedBaseKeys, ...choice }) => choice) };
  });
}

export function normalizeSalesOrder(input) {
  if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > 30) throw fail('Enter between 1 and 30 item lines.');
  const lines = input.lines.map(line => {
    if (!validOrderQuantity(line?.quantity)) throw fail('Enter a positive quantity for each item.');
    const itemId = id(line.itemId, 'item');
    if (line.packingOptionId == null && line.packingOptionRevision == null) return { itemId, quantity: line.quantity };
    if (!Number.isSafeInteger(line.packingOptionRevision) || line.packingOptionRevision < 1) throw fail('Choose a current packing option.');
    return { itemId, quantity: line.quantity, packingOptionId: id(line.packingOptionId, 'packing option'),
      packingOptionRevision: line.packingOptionRevision };
  });
  if (new Set(lines.map(line => line.itemId + ':' + (line.packingOptionId || ''))).size !== lines.length) throw fail('This item and packing choice are already on the order. Update the existing quantity.', 400, 'DUPLICATE_SALES_ITEM');
  const customerId = input.customerId ? id(input.customerId, 'customer') : null;
  const newCustomerName = text(input.newCustomerName, 160, 'new customer name').normalize('NFC').replace(/\s+/g, ' ');
  if ((customerId && newCustomerName) || (!customerId && newCustomerName.length < 2)) throw fail('Choose an existing customer or enter a new customer name.');
  const requestedDispatchDate = text(input.requestedDispatchDate, 10, 'dispatch date');
  if (requestedDispatchDate && (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDispatchDate) || !DateTime.fromISO(requestedDispatchDate).isValid)) throw fail('Enter a valid requested dispatch date.');
  return {
    _id: id(input.clientId, 'request ID'), customerId, newCustomerName, lines, requestedDispatchDate,
    transportName: text(input.transportName, 120, 'transporter'),
    vehicleNo: text(input.vehicleNo, 32, 'vehicle number').toUpperCase(),
    notes: text(input.notes, 500, 'order notes'),
  };
}

export async function createSalesOrder(actor, input) {
  const data = normalizeSalesOrder(input);
  const { companyId, userId } = actor;
  const existingFilter = { companyId, _id: data._id, createdBy: userId };
  try {
    return await mongoose.connection.transaction(async session => {
      const existing = await SalesOrder.findOne(existingFilter).session(session);
      if (existing) return existing;
      const items = await ItemMaster.find({ companyId, ...eligibleItems, _id: { $in: data.lines.map(line => line.itemId) } })
        .select(`${itemDetails} familyId`)
        .populate({ path: 'familyId', select: 'code', match: { companyId } }).session(session).lean();
      if (items.length !== new Set(data.lines.map(line => line.itemId)).size) throw fail('Choose active sellable stock items.');
      const byId = new Map(items.map(item => [String(item._id), item]));
      const optionsByItem = await salesPackingOptions(companyId, items, session);
      const lines = [];
      for (const line of data.lines) {
        const options = optionsByItem.get(line.itemId) || [];
        const selected = line.packingOptionId
          ? options.find(choice => String(choice._id) === line.packingOptionId && choice.revision === line.packingOptionRevision)
          : options.find(choice => choice.isDefault);
        let packing = {};
        if (selected?.packingSource === 'BOM') {
          packing = { packingBomId: selected._id, packingOptionRevision: selected.revision,
            choiceCode: selected.choiceCode, packingLabel: selected.label, unitsPerPack: selected.unitsPerPack,
            packingItemId: selected.packingItemId, baseOnly: true, approvedBaseKeys: selected.approvedBaseKeys };
        } else if (line.packingOptionId) {
          // Older clients can still send an explicitly configured option ID;
          // the picker itself only presents the current BOM bag as default.
          const current = await resolvePackingOption(companyId, line.itemId,
            line.packingOptionId, line.packingOptionRevision, session);
          packing = { packingOptionId: current._id, packingOptionRevision: current.revision,
            choiceCode: current.choiceCode, packingLabel: salesPackingLabel(current), unitsPerPack: current.unitsPerPack,
            packingItemId: current.packingItemId, baseOnly: current.baseOnly };
        } else if (optionsByItem.has(line.itemId)) {
          throw fail('Select an approved packing option for this item.', 409, 'SALES_PACKING_REQUIRED');
        }
        const { name, sku, baseUom, attributes, trackingPolicy } = byId.get(line.itemId);
        lines.push({ itemId: line.itemId, quantity: line.quantity, ...packing,
          name, sku, baseUom, attributes, serialTracked: trackingPolicy?.serialTracked === true });
      }
      // An implicit BOM default and an explicit selection may resolve to the
      // same variant. Check again after the server has resolved every choice.
      if (new Set(lines.map(line => line.itemId + ':' +
        (line.baseOnly && line.unitsPerPack === 1 && line.packingItemId
          ? `bag:${line.packingItemId}` : pinnedPackingId(line)))).size !== lines.length) {
        throw fail('This item and packing choice are already on the order. Update the existing quantity.', 400, 'DUPLICATE_SALES_ITEM');
      }
      validateOrderLineQuantities(lines);
      let customer;
      if (data.customerId) {
        customer = await Party.findOne({ companyId, _id: data.customerId, ...customerFilter }).session(session);
        if (!customer) throw fail('Choose an available customer from this company.', 404, 'CUSTOMER_NOT_FOUND');
      } else {
        const name = data.newCustomerName;
        const fingerprint = createHash('sha256').update(name.toLowerCase()).digest('hex').slice(0, 30).toUpperCase();
        const code = `BP-LEAD-${fingerprint}`;
        const duplicate = await Party.exists({ companyId, $or: [{ code }, { name: new RegExp(`^${escapeRegex(name)}$`, 'i') }, { legalName: new RegExp(`^${escapeRegex(name)}$`, 'i') }] }).session(session);
        if (duplicate) throw fail('A business partner with this name already exists. Search for the customer or ask the office to review it.', 409, 'CUSTOMER_ALREADY_EXISTS');
        [customer] = await Party.create([{ companyId, code, name, roles: ['CUSTOMER'], status: 'inactive', lifecycleStage: 'ONBOARDING', createdBy: userId, updatedBy: userId }], { session });
      }
      await reserveSalesStock(companyId, lines, session);
      const [fulfillment] = await assessSalesFulfillment(companyId, [{ lines }], session);
      const year = DateTime.now().setZone('Asia/Kolkata').year;
      const sequence = await DocumentSequence.findOneAndUpdate({ companyId, type: 'SALES_ORDER', year }, { $inc: { value: 1 } }, { new: true, upsert: true, session });
      const { _id, transportName, vehicleNo, notes, requestedDispatchDate } = data;
      const [order] = await SalesOrder.create([{
        _id, companyId, number: `SO-${year}-${String(sequence.value).padStart(6, '0')}`,
        customerId: customer._id, customerName: customer.name,
        requiresCustomerSetup: customer.lifecycleStage === 'ONBOARDING' || customer.code?.startsWith('BP-LEAD-'),
        createdBy: userId, transportName, vehicleNo, notes, requestedDispatchDate,
        hasAssignableQuantity: true,
        fulfillmentStatusAtSubmission: fulfillment.status,
        lines: lines.map((line, index) => ({
          ...line, fulfillmentStatusAtSubmission: fulfillment.lineStatuses[index],
        })),
      }], { session });
      await queueMobileAlert('sales', order, session);
      let boardQuantity = 0;
      let boardNeedsWork = false;
      for (const [index, line] of lines.entries()) {
        if (byId.get(line.itemId)?.familyId?.code !== 'BOARD') continue;
        boardQuantity += line.quantity;
        boardNeedsWork ||= fulfillment.lineStatuses[index] !== 'AVAILABLE';
      }
      if (boardQuantity) {
        await queueBoardWorkAlert(companyId, 'orders', order._id, order.number, boardQuantity, session,
          boardNeedsWork ? 'Check Board Orders for fulfillment and planning.' : 'Board stock is available.');
      }
      return order;
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const existing = await SalesOrder.findOne(existingFilter);
    if (existing) return existing;
    throw fail('Another order or customer was saved at the same time. Retry, or select the customer if it now exists.', 409, 'SALES_ORDER_CONFLICT');
  }
}

const scope = (actor, office) => ({ companyId: actor.companyId, ...(office ? {} : { createdBy: actor.userId }) });

async function decorate(actor, orders) {
  const filter = { companyId: actor.companyId };
  const [customers, dispatches] = await Promise.all([
    Party.find({ ...filter, _id: { $in: orders.map(order => order.customerId) } }).select(customerFields).lean(),
    DispatchOrder.find({ ...filter, $or: [
      { salesOrderId: { $in: orders.map(order => order._id) } },
      { _id: { $in: orders.map(order => order.dispatchOrderId).filter(Boolean) } },
    ] }).select('salesOrderId status vehicleNo createdAt completedAt transactionIds lines.salesLineIndex lines.quantity lines.itemId lines.packingOptionId lines.packingBomId' +
        (actor.isOwner || actor.permissions?.some(p => ['sales:read', 'sales:post', 'sales:full'].includes(p)) ? ' salesInvoiceId' : '')).sort({ createdAt: 1, _id: 1 }).lean(),
  ]);
  const parties = new Map(customers.map(customer => [String(customer._id), customer]));
  const loads = new Map(dispatches.map(load => [String(load._id), load]));
  const byOrder = new Map();
  for (const load of dispatches) {
    const key = String(load.salesOrderId);
    if (!byOrder.has(key)) byOrder.set(key, []);
    byOrder.get(key).push(load);
  }
  for (const order of orders) registerLegacyLoad(order, loads.get(String(order.dispatchOrderId)));
  const openOrders = orders.filter(order => order.lines.length && !order.cancelledAt
    && order.lines.some(line => salesLineProgress(line).remainingQuantity > 0));
  const assessments = await assessSalesFulfillment(actor.companyId, openOrders);
  const fulfillmentById = new Map(openOrders.map((order, index) => [String(order._id), assessments[index]]));
  return orders.map(order => {
    const customer = parties.get(String(order.customerId));
    const dispatch = loads.get(String(order.dispatchOrderId));
    const fulfillment = fulfillmentById.get(String(order._id));
    const lines = order.lines.map((line, index) => ({ ...line, ...salesLineProgress(line),
      ...(fulfillment && { fulfillmentStatus: fulfillment.lineStatuses[index] }) }));
    const history = byOrder.get(String(order._id)) || [];
    return { ...order, customerName: customer?.name || order.customerName, customerReady: customerReady(customer, order.requiresCustomerSetup),
      status: order.cancelledAt ? 'CANCELLED'
        : lines.length && lines.every(line => line.remainingQuantity === 0) ? 'DISPATCHED'
          : lines.some(line => line.dispatchedQuantity > 0) ? 'PARTIALLY_DISPATCHED'
            : lines.some(line => line.assignedQuantity > 0) ? 'DISPATCH_ASSIGNED' : 'CONFIRMED',
      lines, dispatches: (!history.length && dispatch) ? [dispatch] : history,
      ...(fulfillment && { fulfillmentStatus: fulfillment.status }),
      dispatch: dispatch || null };
  });
}

export async function listSalesOrders(actor, office, { cursor, awaiting } = {}) {
  const filter = scope(actor, office);
  if (awaiting === '1') filter.$and = [awaitingDispatchFilter];
  if (cursor) {
    const parts = typeof cursor === 'string' && /^(.{24})_([a-f\d]{24})$/i.exec(cursor);
    const at = parts ? new Date(parts[1]) : null;
    if (!at || Number.isNaN(at.getTime())) throw fail('Invalid sales order cursor.');
    filter.$or = [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: parts[2] } }];
  }
  const limit = 40;
  const matches = await SalesOrder.find(filter).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean();
  const page = matches.slice(0, limit);
  const last = page.at(-1);
  return {
    orders: await decorate(actor, page),
    nextCursor: matches.length > limit ? `${last.createdAt.toISOString()}_${last._id}` : null,
  };
}

export async function getSalesOrder(actor, orderId, office) {
  const order = await SalesOrder.findOne({ ...scope(actor, office), _id: id(orderId, 'sales order') }).lean();
  if (!order) throw fail('Sales order not found.', 404, 'SALES_ORDER_NOT_FOUND');
  return (await decorate(actor, [order]))[0];
}

function selectLoadLines(order, requested) {
  if (requested === undefined) return order.lines.map((line, lineIndex) =>
    ({ lineIndex, quantity: salesLineProgress(line).assignableQuantity })).filter(row => row.quantity > 0);
  if (!Array.isArray(requested) || !requested.length || requested.length > order.lines.length) {
    throw fail('Choose at least one sales line for this truck.');
  }
  const seen = new Set();
  return requested.map(row => {
    const index = row?.lineIndex;
    if (!Number.isSafeInteger(index) || index < 0 || index >= order.lines.length || seen.has(index)
      || !validOrderQuantity(row?.quantity)) throw fail('Choose each sales line once and enter a positive truck quantity.');
    seen.add(index);
    return { lineIndex: index, quantity: row.quantity };
  });
}

// Move only uncommitted holds; a truck at warehouse B must not borrow the
// stock already promised to another open truck at warehouse A.
async function pinTruckWarehouse(order, truck, otherLoads, session) {
  const dest = String(truck.warehouseId);
  for (const row of truck.lines) {
    const index = salesLineIndex(order.lines, row);
    const line = order.lines[index];
    const held = (line.reservations || []).map(entry => entry.toObject());
    if (!held.some(entry => String(entry.warehouseId) !== dest)) continue;
    const committed = new Map();
    for (const load of otherLoads) {
      const sibling = load.lines.find(entry => salesLineIndex(order.lines, entry) === index);
      if (sibling) committed.set(String(load.warehouseId), roundQty((committed.get(String(load.warehouseId)) || 0) + sibling.quantity));
    }
    const required = roundQty(row.quantity + (committed.get(dest) || 0));
    const destHeld = held.filter(entry => String(entry.warehouseId) === dest);
    const destQty = roundQty(destHeld.reduce((n, entry) => n + entry.quantity, 0));
    if (destQty >= required) continue;
    let toMove = roundQty(required - destQty);
    const moved = [];
    const retained = [];
    for (const entry of held.filter(entry => String(entry.warehouseId) !== dest)) {
      const key = String(entry.warehouseId);
      const protectedQty = Math.min(entry.quantity, committed.get(key) || 0);
      committed.set(key, roundQty((committed.get(key) || 0) - protectedQty));
      const releasing = Math.min(toMove, roundQty(entry.quantity - protectedQty));
      if (releasing > 0) moved.push({ ...entry, quantity: releasing });
      if (releasing < entry.quantity) retained.push({ ...entry, quantity: roundQty(entry.quantity - releasing) });
      toMove = roundQty(toMove - releasing);
    }
    await releaseSalesReservations(order.companyId, [{ reservations: moved }], session);
    const desired = { ...line.toObject(), quantity: required, dispatchedQuantity: 0, reservations: destHeld };
    await reserveSalesStock(order.companyId, [desired], session, { warehouseId: truck.warehouseId });
    if (roundQty(desired.reservations.reduce((n, entry) => n + entry.quantity, 0)) < required) {
      throw fail('The selected warehouse cannot supply this truck. Choose another warehouse or a smaller quantity.',
        409, 'SALES_DISPATCH_WAREHOUSE_SHORTAGE');
    }
    line.reservations = [...retained, ...desired.reservations];
  }
}

export async function assignSalesDispatch(actor, orderId, input) {
  const filter = { companyId: actor.companyId, _id: id(orderId, 'sales order') };
  return mongoose.connection.transaction(async session => {
    // Competing assignments must see the winner's dispatch and counters, even
    // when they replay the same client-generated dispatch ID simultaneously.
    const order = await SalesOrder.findOneAndUpdate(filter, { $inc: { dispatchAssignmentVersion: 1 } },
      { new: true, session, timestamps: false });
    if (!order) throw fail('Sales order not found.', 404, 'SALES_ORDER_NOT_FOUND');
    if (order.cancelledAt) throw fail('This sales order is cancelled.', 409, 'SALES_ORDER_CANCELLED');
    const clientId = id(input.clientId, 'dispatch request');
    const warehouseId = id(input.warehouseId, 'warehouse');
    const assignedTo = id(input.assignedTo, 'dispatcher');
    const vehicleNo = (text(input.vehicleNo, 32, 'vehicle number') || order.vehicleNo || '').toUpperCase();
    const loads = await DispatchOrder.find({ companyId: actor.companyId, $or: [
      { salesOrderId: order._id, status: 'ASSIGNED' }, { _id: order.dispatchOrderId },
      { salesOrderId: order._id, _id: clientId },
    ] }).select('-scans').session(session).lean();
    const previous = loads.find(load => String(load._id) === String(order.dispatchOrderId));
    registerLegacyLoad(order, previous);
    const requestedLines = selectLoadLines(order, input.lines);
    const replay = loads.find(load => String(load._id) === clientId);
    if (replay) {
      if (replay.status === 'CANCELLED') throw fail('That dispatch was cancelled. Create a new truck assignment.', 409, 'SALES_DISPATCH_CANCELLED');
      const sameLines = input.lines === undefined || (replay.lines.length === requestedLines.length
        && replay.lines.every(row => requestedLines.some(({ lineIndex, quantity }) =>
          lineIndex === salesLineIndex(order.lines, row) && quantity === row.quantity)));
      if (!sameLines || String(replay.createdBy) !== String(actor.userId) || String(replay.assignedTo) !== assignedTo
        || String(replay.warehouseId) !== warehouseId || replay.vehicleNo !== vehicleNo) {
        throw fail('This request identifier belongs to a different truck assignment.', 409, 'DISPATCH_CONFLICT');
      }
      return replay;
    }
    if (!requestedLines.length && input.lines === undefined && previous) return previous; // older whole-order clients
    for (const { lineIndex, quantity } of requestedLines) {
      if (quantity > salesLineProgress(order.lines[lineIndex]).assignableQuantity) {
        throw fail('Truck quantity exceeds the unassigned balance on this sales line. Refresh the order.', 409, 'SALES_DISPATCH_QUANTITY_EXCEEDED');
      }
    }
    const customer = await Party.findOne({ companyId: actor.companyId, _id: order.customerId }).select(customerFields).session(session).lean();
    if (!customerReady(customer, order.requiresCustomerSetup)) {
      throw fail('Complete the customer’s name and delivery address, then set customer status and lifecycle to Active before assigning a dispatch.', 409, 'CUSTOMER_SETUP_REQUIRED');
    }
    const requested = [order.requestedDispatchDate && `Requested: ${order.requestedDispatchDate}`, order.transportName && `Transporter: ${order.transportName}`, order.notes].filter(Boolean).join('\n');
    const dispatch = await createDispatch(actor, {
      clientId, warehouseId, assignedTo, vehicleNo,
      reference: `${order.number} · ${customer.name}`.slice(0, 100),
      notes: [text(input.notes, 300, 'loading notes'), requested].filter(Boolean).join('\n').slice(0, 500),
      lines: requestedLines.map(({ lineIndex, quantity }) => {
        const line = order.lines[lineIndex];
        return { salesLineIndex: lineIndex, itemId: String(line.itemId), quantity,
        ...(pinnedPackingId(line) && { packingOptionId: line.packingOptionId, packingBomId: line.packingBomId,
          packingOptionRevision: line.packingOptionRevision, approvedBaseKeys: line.approvedBaseKeys,
          choiceCode: line.choiceCode, unitsPerPack: line.unitsPerPack, packingLabel: line.packingLabel,
          packingItemId: line.packingItemId, baseOnly: line.baseOnly,
          packingKey: line.packingBomId ? blanketBaseReceiptKey(line.packingItemId)
            : approvedPackingKey(line.packingOptionId, line.packingOptionRevision) }) };
      }),
    }, { session, salesOrderId: order._id, salesOrderNumber: order.number, customerName: customer.name });
    if (dispatch.status === 'CANCELLED') {
      throw fail('That dispatch was cancelled. Reopen the dispatch form to create a new assignment.', 409, 'SALES_DISPATCH_CANCELLED');
    }
    await pinTruckWarehouse(order, dispatch, loads.filter(load => load.status === 'ASSIGNED'), session);
    for (const { lineIndex, quantity } of requestedLines) {
      const line = order.lines[lineIndex];
      line.assignedQuantity = roundQty((line.assignedQuantity || 0) + quantity);
    }
    order.hasAssignableQuantity = order.lines.some(line => salesLineProgress(line).assignableQuantity > 0);
    order.dispatchOrderIds = [...(order.dispatchOrderIds || []), dispatch._id];
    order.dispatchOrderId = dispatch._id;
    await order.save({ session });
    return dispatch;
  });
}

export async function cancelSalesOrder(actor, orderId) {
  const filter = { companyId: actor.companyId, _id: id(orderId, 'sales order') };
  return mongoose.connection.transaction(async session => {
    const order = await SalesOrder.findOneAndUpdate({ ...filter, dispatchOrderId: null, cancelledAt: null },
      { $set: { cancelledAt: new Date(), cancelledBy: actor.userId } }, { new: true, session });
    if (!order) throw fail('Only a sales order awaiting dispatch can be cancelled.', 409, 'SALES_ORDER_NOT_CANCELLABLE');
    await releaseSalesReservations(actor.companyId, order.lines, session);
    await order.save({ session });
    return order;
  });
}
