import Company from '../models/Company.js';
import Party from '../models/Party.js';
import ItemMaster from '../models/ItemMaster.js';
import SalesOrder from '../models/SalesOrder.js';
import DispatchOrder from '../models/DispatchOrder.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import { AppError } from '../utils/errorHandler.js';
import { validateGstin } from './salesAccounting.js';
import { validateOrderLineQuantities } from './dispatchService.js';

export const invalid = (message, statusCode = 400) => new AppError(message, { statusCode, code: 'SALES_VALIDATION' });
export function id(value) {
  if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) throw invalid('Invalid sales reference.');
  return value.toLowerCase();
}
export function text(value, limit, required = false) {
  if (value == null) value = '';
  if (typeof value !== 'string' || value.trim().length > limit || (required && !value.trim())) {
    throw invalid('Enter a valid value up to ' + limit + ' characters.');
  }
  return value.trim();
}
const search = (value, keys) => {
  const term = text(value, 100);
  if (!term) return {};
  const re = new RegExp(term.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'), 'i');
  return { $or: keys.map(key => ({ [key]: re })) };
};
const customers = { roles: 'CUSTOMER', status: 'active' };
const partyFields = 'name legalName taxProfile paymentTerms addresses currency';
const items = { status: 'active', 'capabilities.inventory': true, 'capabilities.sellable': true };
const itemFields = 'name sku attributes baseUom trackingPolicy.serialTracked';
const join = (...parts) => parts.filter(Boolean).join(', ');

function snapshot(source, seller, strict) {
  if (!source) throw invalid(seller ? 'Company not found.' : 'Choose an active customer.', 404);
  const tax = source.taxProfile || {};
  const gstin = (seller ? source.taxInfo?.gstNumber : tax.taxId)?.trim().toUpperCase() || '';
  const billing = source.addresses?.additionalAddresses?.find(a => a.isActive !== false && a.purposes?.includes('billing'));
  const address = (seller ? source.address : billing || source.addresses?.primaryAddress) || {};
  const street = join(address.street || address.line1, address.line2, address.area);
  const pin = address.postalCode || address.pincode;
  if (strict) {
    if (source.currency !== 'INR' || !['INDIA','IN'].includes(address.country?.trim().toUpperCase())
      || ['OVERSEAS','SEZ'].includes(tax.gstRegistrationType)) {
      throw invalid('This sales book supports domestic INR transactions outside SEZ only. Check currency, country and registration.');
    }
    if (!street || !address.city || !address.state || !/^[1-9]\d{5}$/.test(pin) || address.isActive === false) {
      throw invalid('Complete the ' + (seller ? 'company' : 'customer billing') + ' address, city, state and six-digit PIN.');
    }
    if (!seller && (Boolean(gstin) !== !!tax.isTaxRegistered || (gstin && tax.taxIdType !== 'GSTIN'))) {
      throw invalid('Check customer GST registration and GSTIN in Business Partners.');
    }
    if (seller || gstin) validateGstin(gstin);
  }
  return {
    _id: source._id, name: source.companyName || source.legalName || source.name,
    address: join(street, address.city, address.state, pin), street, city: address.city,
    pin, gstin, stateCode: gstin.slice(0, 2),
    ...(!seller && { netDays: source.paymentTerms?.type === 'DUE_ON_RECEIPT' ? 0 : source.paymentTerms?.netDays ?? 30 }),
  };
}

function itemRow(item) {
  const specs = new Map(item.attributes?.map(a => [a.code, a]));
  const dims = ['length', 'width', 'thickness'].map(k => specs.get(k)?.normalizedValue);
  const description = join(item.name, specs.get('classification_temperature')?.displayValue, specs.get('density')?.displayValue,
    dims.every(Boolean) ? dims.join(' × ') + ' mm' : '');
  return { _id: item._id, sku: item.sku, name: item.name, description, unit: item.baseUom,
    serialTracked: !!item.trackingPolicy?.serialTracked };
}
export async function salesItems({ companyId }, query) {
  const rows = await ItemMaster.find({ companyId, ...items, ...search(query, ['sku','name','attributes.displayValue']) })
    .select(itemFields).sort({ name: 1, sku: 1 }).limit(50).lean();
  return rows.map(item => ({ ...itemRow(item), attributes: item.attributes ?? [] }));
}
export async function salesEntry({ companyId }, query) {
  const [company, parties, loads] = await Promise.all([
    Company.findById(companyId).lean(),
    Party.find({ companyId, ...customers, ...search(query, ['name','legalName','code','taxProfile.taxId']) })
      .select(partyFields).sort({ name: 1 }).limit(50).lean(),
    DispatchOrder.find({ companyId, status: 'COMPLETED', salesInvoiceId: null,
      ...search(query, ['reference','customerName','vehicleNo','salesOrderNumber']) })
      .select('reference customerName vehicleNo salesOrderNumber salesOrderId').sort({ completedAt: -1 }).limit(50).lean(),
  ]);
  const orders = await SalesOrder.find({ companyId, _id: { $in: loads.map(d => d.salesOrderId).filter(Boolean) } })
    .select('customerId').lean();
  const links = new Map(orders.map(o => [String(o._id), o.customerId]));
  return { seller: snapshot(company, true, false), customers: parties.map(p => snapshot(p, false, false)),
    dispatches: loads.map(d => ({ ...d, customerId: links.get(String(d.salesOrderId)) })) };
}

export async function salesDispatch({ companyId }, dispatchId, session = null) {
  const d = await DispatchOrder.findOne({ companyId, _id: id(dispatchId), status: 'COMPLETED', salesInvoiceId: null })
    .select('-scans').session(session).lean();
  if (!d) throw invalid('Select a completed dispatch that has not already been billed.', 409);
  let customer = null;
  if (d.salesOrderId) {
    const order = await SalesOrder.findOne({ companyId, _id: d.salesOrderId, cancelledAt: null,
      $or: [{ dispatchOrderIds: d._id }, { dispatchOrderId: d._id }] })
      .select('customerId').session(session).lean();
    if (!order) throw invalid('The dispatch is missing its confirmed order.', 409);
    const party = await Party.findOne({ companyId, _id: order.customerId, ...customers })
      .select(partyFields).session(session).lean();
    customer = snapshot(party, false, false);
  }
  const issued = await InventoryTransaction.find({ companyId, _id: { $in: d.transactionIds }, type: 'ISSUE',
    referenceType: 'DISPATCH_ORDER', referenceId: String(d._id), status: 'POSTED' })
    .select('entries.itemId entries.direction entries.baseUom entries.quantity entries.warehouseId')
    .session(session).lean();
  const issuedById = new Map(issued.map(t => [String(t._id), t.entries]));
  if (issuedById.size !== d.lines.length || d.transactionIds.length !== d.lines.length) {
    throw invalid('Dispatch lines do not agree with the stock issue. Review inventory first.', 409);
  }
  const catalog = await ItemMaster.find({ companyId, _id: { $in: d.lines.map(l => l.itemId) } })
    .select(itemFields).session(session).lean();
  const products = new Map(catalog.map(p => [String(p._id), itemRow(p)]));
  const billedByItem = new Map();
  for (const [index, l] of d.lines.entries()) {
    const entries = issuedById.get(String(d.transactionIds[index]));
    const line = entries?.[0];
    if (entries?.length !== 1 || String(line.itemId) !== String(l.itemId) || line.quantity !== l.quantity || line.direction !== 'OUT'
      || line.baseUom !== l.baseUom || String(line.warehouseId) !== String(d.warehouseId)) {
      throw invalid('Dispatch quantities do not agree with the stock issue. Review inventory first.', 409);
    }
    const key = String(l.itemId);
    const billed = billedByItem.get(key);
    if (billed) billed.quantity = Number((billed.quantity + l.quantity).toFixed(6));
    else billedByItem.set(key, { itemId: l.itemId, sku: l.sku, description: products.get(key)?.description || l.name,
      unit: l.baseUom, quantity: l.quantity, serialTracked: l.serialTracked });
  }
  const lines = [...billedByItem.values()];
  return { _id: d._id, reference: d.reference, vehicleNo: d.vehicleNo, customer, customerId: customer?._id,
    salesOrderNumber: d.salesOrderNumber, lines };
}

export function checkDispatch(invoice, dispatch) {
  const goods = invoice.lines.filter(l => l.itemId);
  if ((dispatch.customerId && String(dispatch.customerId) !== String(invoice.customerId))
    || !goods.length || goods.length !== dispatch.lines.length || goods.some(g => !dispatch.lines.some(l =>
      String(l.itemId) === String(g.itemId) && l.quantity === Number(g.quantity) && l.unit === g.unit))) {
    throw invalid('The customer, products, units and full quantities must match the dispatch.', 409);
  }
}

export async function invoiceSource(actor, input, session) {
  const { companyId } = actor;
  const seller = snapshot(await Company.findById(companyId).session(session).lean(), true, true);
  const customerId = id(input.customerId);
  const customer = snapshot(await Party.findOne({ companyId, _id: customerId, ...customers })
    .select(partyFields).session(session).lean(), false, true);
  if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > 100) throw invalid('Enter 1 to 100 lines.');
  const lines = input.lines.map(l => {
    if (!l || typeof l !== 'object') throw invalid('Invalid sales line.');
    const { description, unit, quantity, rate, discountPercent, gstRate } = l;
    const hsn = text(l.hsn, 8, true);
    if (l.itemId ? /^99/.test(hsn) : !/^99\d{4}$/.test(hsn)) throw invalid('Use an HSN for goods or a six-digit service SAC starting with 99.');
    return { description, hsn, unit, quantity, rate, discountPercent, gstRate, ...(l.itemId && { itemId: id(l.itemId) }) };
  });
  const goods = lines.filter(l => l.itemId);
  if (goods.length > 30 || new Set(goods.map(l => l.itemId)).size !== goods.length) throw invalid('Use up to 30 unique goods lines.');
  const source = { seller, customer, customerId, lines, shippingAddress: text(input.shippingAddress, 500) || customer.address };
  if (input.dispatchId) {
    if (input.billFirst) throw invalid('Choose either a dispatch or bill first.');
    const dispatch = await salesDispatch(actor, input.dispatchId, session);
    checkDispatch(source, dispatch);
    for (const g of goods) g.sku = dispatch.lines.find(l => String(l.itemId) === g.itemId).sku;
    return { ...source, dispatchId: dispatch._id, dispatchReference: dispatch.reference,
      vehicleNo: dispatch.vehicleNo, salesOrderNumber: dispatch.salesOrderNumber };
  }
  if (input.billFirst === true && goods.length) {
    const rows = await ItemMaster.find({ companyId, ...items, _id: { $in: goods.map(g => g.itemId) } })
      .select(itemFields).session(session).lean();
    validateOrderLineQuantities(goods.map(g => {
      const item = rows.find(p => String(p._id) === g.itemId);
      if (!item || item.baseUom !== g.unit) throw invalid('Use an active sellable product in its base unit.');
      g.sku = item.sku;
      return { quantity: Number(g.quantity), name: item.name, baseUom: item.baseUom, serialTracked: !!item.trackingPolicy?.serialTracked };
    }));
    return { ...source, billFirst: true };
  }
  if (goods.length || input.billFirst) throw invalid('Choose completed dispatch or bill first for goods.');
  return source;
}
