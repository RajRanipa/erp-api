import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { DateTime } from 'luxon';
import DispatchOrder from '../models/DispatchOrder.js';
import DocumentSequence from '../models/DocumentSequence.js';
import InventoryLot from '../models/InventoryLot.js';
import ItemMaster from '../models/ItemMaster.js';
import Party from '../models/Party.js';
import SalesOrder from '../models/SalesOrder.js';
import Warehouse from '../models/Warehouse.js';
import { AppError } from '../utils/errorHandler.js';
import { createDispatch } from './dispatchService.js';
import { itemPickerSearchTokens } from './itemMasterService.js';

const fail = (message, statusCode = 400, code = 'INVALID_SALES_ORDER') => new AppError(message, { statusCode, code });
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const customerFilter = {
  roles: 'CUSTOMER',
  $or: [{ status: 'active' }, { status: 'inactive', lifecycleStage: 'ONBOARDING' }],
};
const eligibleItems = { status: 'active', 'capabilities.sellable': true, 'capabilities.inventory': true, 'trackingPolicy.serialTracked': true };
const itemDetails = 'name sku baseUom attributes';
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

export async function findSalesItems(actor, search) {
  const q = text(search, 150, 'item search').replace(/(\d)\s*[°º]\s*c\b/gi, '$1');
  const tokens = itemPickerSearchTokens(q);
  const filter = { companyId: actor.companyId, ...eligibleItems };
  const limit = 40;
  const find = (query, count) => ItemMaster.find(query).select(itemDetails).sort({ name: 1, sku: 1, _id: 1 }).limit(count).lean();
  const items = await find(tokens.length ? { ...filter, searchTokens: { $all: tokens } } : filter, limit);
  if (tokens.length && items.length < limit) {
    // Older items may be missing indexed prefixes. Match their actual names,
    // SKUs and specifications without changing the sales eligibility rules.
    const words = tokens.map(token => {
      const literal = escapeRegex(token);
      const partialName = new RegExp(literal, 'i');
      const match = new RegExp(`(?:^|[^a-z0-9])${literal}`, 'i');
      return { $or: [{ searchTokens: token }, { name: partialName }, { sku: partialName },
        { 'attributes.displayValue': match }, { 'attributes.normalizedValue': match }, { 'attributes.unit': match }] };
    });
    items.push(...await find({ ...filter, _id: { $nin: items.map(item => item._id) }, $and: words }, limit - items.length));
  }
  if (!items.length) return [];

  const companyId = new mongoose.Types.ObjectId(String(actor.companyId));
  const warehouses = await Warehouse.distinct('_id', { companyId, status: 'active' });
  const lots = await InventoryLot.aggregate([
    { $match: { companyId, itemId: { $in: items.map(item => item._id) }, warehouseId: { $in: warehouses },
      status: 'OPEN', qualityStatus: 'AVAILABLE', processStatus: { $in: ['AVAILABLE', 'PACKED'] },
      onHandQuantity: { $gt: 0 }, $expr: { $gt: ['$onHandQuantity', { $ifNull: ['$reservedQuantity', 0] }] } } },
    { $group: { _id: '$itemId', labels: { $addToSet: { $ifNull: ['$packingLabel', 'Unpacked'] } } } },
  ]);
  const packingByItem = new Map(lots.map(({ _id, labels }) => [String(_id),
    [...new Set(labels.map(label => label?.trim() || 'Unpacked'))].sort()]));
  return items.map(item => ({ ...item, packingLabels: packingByItem.get(String(item._id)) || [] }));
}

export function normalizeSalesOrder(input) {
  if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > 30) throw fail('Enter between 1 and 30 item lines.');
  const lines = input.lines.map(line => {
    if (!Number.isSafeInteger(line?.quantity) || line.quantity < 1) throw fail('Enter a positive whole quantity for each item.');
    return { itemId: id(line.itemId, 'item'), quantity: line.quantity };
  });
  if (new Set(lines.map(line => line.itemId)).size !== lines.length || lines.reduce((total, line) => total + line.quantity, 0) > 1000) {
    throw fail('Use one line per item and at most 1,000 units per order.');
  }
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
      const items = await ItemMaster.find({ companyId, ...eligibleItems, _id: { $in: data.lines.map(line => line.itemId) } }).select(itemDetails).session(session).lean();
      if (items.length !== data.lines.length) throw fail('Only active, sellable, serial-tracked items can be ordered through this dispatch workflow.');
      const byId = new Map(items.map(item => [String(item._id), item]));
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
      const year = DateTime.now().setZone('Asia/Kolkata').year;
      const sequence = await DocumentSequence.findOneAndUpdate({ companyId, type: 'SALES_ORDER', year }, { $inc: { value: 1 } }, { new: true, upsert: true, session });
      const { _id, transportName, vehicleNo, notes, requestedDispatchDate } = data;
      const [order] = await SalesOrder.create([{
        _id, companyId, number: `SO-${year}-${String(sequence.value).padStart(6, '0')}`,
        customerId: customer._id, customerName: customer.name,
        requiresCustomerSetup: customer.lifecycleStage === 'ONBOARDING' || customer.code?.startsWith('BP-LEAD-'),
        createdBy: userId, transportName, vehicleNo, notes, requestedDispatchDate,
        lines: data.lines.map(line => {
          const item = byId.get(line.itemId);
          return { ...line, name: item.name, sku: item.sku, baseUom: item.baseUom, attributes: item.attributes };
        }),
      }], { session });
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
    DispatchOrder.find({ ...filter, _id: { $in: orders.map(order => order.dispatchOrderId).filter(Boolean) } }).select('status vehicleNo completedAt').lean(),
  ]);
  const parties = new Map(customers.map(customer => [String(customer._id), customer]));
  const loads = new Map(dispatches.map(load => [String(load._id), load]));
  return orders.map(order => {
    const customer = parties.get(String(order.customerId));
    const dispatch = loads.get(String(order.dispatchOrderId));
    return { ...order, customerName: customer?.name || order.customerName, customerReady: customerReady(customer, order.requiresCustomerSetup),
      status: order.cancelledAt ? 'CANCELLED' : dispatch?.status === 'COMPLETED' ? 'DISPATCHED' : order.dispatchOrderId ? 'DISPATCH_ASSIGNED' : 'CONFIRMED',
      dispatch: dispatch || null };
  });
}

export async function listSalesOrders(actor, office, { cursor, awaiting } = {}) {
  const filter = scope(actor, office);
  if (awaiting === '1') Object.assign(filter, { dispatchOrderId: null, cancelledAt: null });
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

export async function assignSalesDispatch(actor, orderId, input) {
  const filter = { companyId: actor.companyId, _id: id(orderId, 'sales order') };
  return mongoose.connection.transaction(async session => {
    const order = await SalesOrder.findOne(filter).session(session);
    if (!order) throw fail('Sales order not found.', 404, 'SALES_ORDER_NOT_FOUND');
    if (order.cancelledAt) throw fail('This sales order is cancelled.', 409, 'SALES_ORDER_CANCELLED');
    if (order.dispatchOrderId) {
      const previous = await DispatchOrder.findOne({ _id: order.dispatchOrderId, companyId: actor.companyId }).session(session);
      if (previous) return previous;
      throw fail('The dispatch link is unavailable. Ask the office to review it.', 409, 'SALES_ORDER_DISPATCH_MISSING');
    }
    const customer = await Party.findOne({ companyId: actor.companyId, _id: order.customerId }).select(customerFields).session(session).lean();
    if (!customerReady(customer, order.requiresCustomerSetup)) {
      throw fail('Complete the customer’s name and delivery address, then set customer status and lifecycle to Active before assigning a dispatch.', 409, 'CUSTOMER_SETUP_REQUIRED');
    }
    const requested = [order.requestedDispatchDate && `Requested: ${order.requestedDispatchDate}`, order.transportName && `Transporter: ${order.transportName}`, order.notes].filter(Boolean).join('\n');
    const dispatch = await createDispatch(actor, {
      clientId: input.clientId, warehouseId: input.warehouseId, assignedTo: input.assignedTo,
      vehicleNo: text(input.vehicleNo, 32, 'vehicle number') || order.vehicleNo,
      reference: `${order.number} · ${customer.name}`.slice(0, 100),
      notes: [text(input.notes, 300, 'loading notes'), requested].filter(Boolean).join('\n').slice(0, 500),
      lines: order.lines.map(line => ({ itemId: String(line.itemId), quantity: line.quantity })),
    }, { session, salesOrderId: order._id });
    if (dispatch.status === 'CANCELLED') {
      throw fail('That dispatch was cancelled. Reopen the dispatch form to create a new assignment.', 409, 'SALES_DISPATCH_CANCELLED');
    }
    order.dispatchOrderId = dispatch._id;
    await order.save({ session });
    return dispatch;
  });
}

export async function cancelSalesOrder(actor, orderId) {
  const filter = { companyId: actor.companyId, _id: id(orderId, 'sales order') };
  const order = await SalesOrder.findOneAndUpdate({ ...filter, dispatchOrderId: null, cancelledAt: null },
    { $set: { cancelledAt: new Date(), cancelledBy: actor.userId } }, { new: true });
  if (!order) throw fail('Only a sales order awaiting dispatch can be cancelled.', 409, 'SALES_ORDER_NOT_CANCELLABLE');
  return order;
}
