import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { DateTime } from 'luxon';
import SalesVoucher, { SalesBook, voucherKinds } from '../models/SalesVoucher.js';
import DocumentSequence from '../models/DocumentSequence.js';
import DispatchOrder from '../models/DispatchOrder.js';
import SalesSubmission from '../models/SalesSubmission.js';
import { calculateSale, parseAmountPaise, salesJournal, validateStateCode } from './salesAccounting.js';
import { checkDispatch, id, invalid, invoiceSource, salesDispatch, text } from './salesSources.js';
import { awaitingDispatch } from './salesReports.js';

const zone = 'Asia/Kolkata';
const today = () => DateTime.now().setZone(zone).toISODate();
const prefixes = { INVOICE: 'SI', RECEIPT: 'RC', CREDIT_NOTE: 'CN', DEBIT_NOTE: 'DN', REFUND: 'RF', REVERSAL: 'RV' };
const components = ['taxablePaise','cgstPaise','sgstPaise','igstPaise','totalPaise'];
const zeros = { taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, discountPaise: 0, roundOffPaise: 0, totalPaise: 0 };
const required = (v, limit) => text(v, limit, true);
function safe(n) {
  if (!Number.isSafeInteger(n)) throw invalid('Sales amount exceeds supported precision.');
  return n;
}
function hash(obj) {
  const json = JSON.stringify(obj, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash('sha256').update(json).digest('hex');
}
function day(value, isDue = false) {
  if (typeof value !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(value)
    || !DateTime.fromISO(value, { zone }).isValid || (!isDue && value > today())) throw invalid('Check voucher and due dates. Future postings are disabled.');
  return value;
}

export async function withSalesBook({ companyId }, work) {
  // Acquire the write lock before reading bill balances. A retried transaction
  // sees the previous cashier's committed voucher and recomputes the preview.
  await SalesBook.updateOne({ _id: companyId }, { $setOnInsert: { revision: 0 } }, { upsert: true });
  return mongoose.connection.transaction(async session => {
    const book = await SalesBook.findOneAndUpdate({ _id: companyId }, { $inc: { revision: 1 } }, { new: true, session }).lean();
    return work(session, book);
  }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
}

export async function closeSalesPeriod(actor, date) {
  if (day(date) >= today()) throw invalid('Close through a past date.');
  return withSalesBook(actor, async (session, book) => {
    if (book.closedThrough >= date) throw invalid('This period is already closed.', 409);
    await SalesBook.updateOne({ _id: actor.companyId }, { $set: { closedThrough: date },
      $push: { closures: { date, by: actor.userId, at: new Date() } } }, { session });
    return { closedThrough: date };
  });
}

async function numberFor(companyId, kind, date, session) {
  const year = Number(date.slice(0, 4)) - (Number(date.slice(5, 7)) < 4 ? 1 : 0);
  const seq = await DocumentSequence.findOneAndUpdate({ companyId, type: 'SALES_' + kind, year },
    { $inc: { value: 1 } }, { new: true, upsert: true, session }).lean();
  if (seq.value > 9999999) throw invalid('Voucher number series exhausted.');
  return prefixes[kind] + '/' + String(year).slice(2) + String(year + 1).slice(2) + '/' + String(seq.value).padStart(6, '0');
}

export async function loadVoucher({ companyId }, voucherId, session = null) {
  const voucher = await SalesVoucher.findOne({ companyId, _id: id(voucherId) }).select('-requestId -requestHash').session(session).lean();
  if (!voucher) throw invalid('Sales voucher not found.', 404);
  return voucher;
}

function lineBalances(invoice, related) {
  const balances = invoice.lines.map(l => Object.fromEntries(components.map(k => [k, l[k]])));
  for (const row of related) {
    if (!row.salesSign || row.kind === 'REVERSAL' || row.reversedById) continue;
    for (const l of row.lines) {
      for (const k of components) balances[l.lineIndex][k] = safe(balances[l.lineIndex][k] + row.salesSign * l[k]);
    }
  }
  return balances;
}

async function billState(invoice, session) {
  const rows = await SalesVoucher.find({ companyId: invoice.companyId, invoiceId: invoice._id })
    .select('number date kind totals reversalOf receivablePaise salesSign lines')
    .sort({ date: 1, createdAt: 1, _id: 1 }).session(session).lean();
  const reversed = new Map(rows.filter(r => r.reversalOf).map(r => [String(r.reversalOf), r._id]));
  for (const row of rows) row.reversedById = reversed.get(String(row._id));
  return {
    rows, reversed, remaining: lineBalances(invoice, rows),
    balance: rows.reduce((sum, r) => safe(sum + r.receivablePaise), invoice.receivablePaise),
    rounding: rows.reduce((sum, r) => sum + r.salesSign * r.totals.roundOffPaise, invoice.totals.roundOffPaise),
  };
}

export async function salesDetail(actor, voucherId) {
  const result = await loadVoucher(actor, voucherId);
  if (result.kind !== 'INVOICE') {
    const reversed = await SalesVoucher.exists({ companyId: actor.companyId, reversalOf: result._id });
    return { ...result, reversedById: reversed?._id };
  }
  const state = await billState(result, null);
  if (result.billFirst) {
    const dispatch = await DispatchOrder.findOne({ companyId: actor.companyId, salesInvoiceId: result._id })
      .select('reference vehicleNo salesOrderNumber').lean();
    if (dispatch) Object.assign(result, { dispatchId: dispatch._id, dispatchReference: dispatch.reference,
      salesOrderNumber: dispatch.salesOrderNumber, vehicleNo: dispatch.vehicleNo });
  }
  return { ...result, balancePaise: state.balance, reversedById: state.reversed.get(voucherId),
    lines: result.lines.map((l, i) => ({ ...l, remainingTaxablePaise: state.remaining[i].taxablePaise })),
    related: state.rows.map(({ lines, ...row }) => row) };
}

async function assignDispatch(actor, invoiceId, dispatchId, session) {
  const result = await DispatchOrder.updateOne({ companyId: actor.companyId, _id: dispatchId, salesInvoiceId: null, status: 'COMPLETED' },
    { $set: { salesInvoiceId: invoiceId }, $push: { billingHistory: { invoiceId, by: actor.userId, at: new Date(), action: 'LINK' } } }, { session });
  if (!result.matchedCount) throw invalid('Dispatch already billed or unavailable.', 409);
}

export async function linkSalesDispatch(actor, invoiceId, dispatchId) {
  return withSalesBook(actor, async session => {
    const invoice = await loadVoucher(actor, invoiceId, session);
    const filter = { companyId: actor.companyId };
    if (!invoice.billFirst || invoice.kind !== 'INVOICE'
      || await SalesVoucher.exists({ ...filter, reversalOf: invoice._id }).session(session)) throw invalid('Choose an active bill-first invoice.');
    const linked = await DispatchOrder.findOne({ ...filter, salesInvoiceId: invoice._id }).select('_id').session(session);
    if (linked && String(linked._id) !== dispatchId) throw invalid('Invoice already linked.', 409);
    if (!linked) {
      const dispatch = await salesDispatch(actor, dispatchId, session);
      if (!dispatch.customerId) throw invalid('Use a sales-order dispatch with the same customer.');
      checkDispatch(invoice, dispatch);
      await assignDispatch(actor, invoiceId, dispatchId, session);
    }
    return { invoiceId, dispatchId };
  });
}

function noteAmounts(invoice, state, input) {
  const credit = input.kind === 'CREDIT_NOTE';
  if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > invoice.lines.length) throw invalid('Select invoice lines.');
  const used = new Set();
  const totals = { ...zeros };
  const lines = input.lines.map(l => {
    const index = l?.lineIndex;
    const original = invoice.lines[index];
    if (!Number.isInteger(index) || !original || used.has(index)) throw invalid('Select each original line only once.');
    used.add(index);
    const remaining = state.remaining[index];
    let line;
    if (credit && l.full === true) {
      if (!remaining.taxablePaise) throw invalid('Line already credited.');
      // A final adjustment consumes the exact remaining tax, including any
      // paise from inclusive rates and prior partial credits.
      line = { ...original, ...remaining, lineIndex: index, discountPercent: 0,
        discountPaise: 0, quantity: 1, unit: 'value', rate: remaining.taxablePaise / 100 };
    } else {
      const { lines: [calculated] } = calculateSale({ sellerStateCode: invoice.seller.stateCode,
        placeOfSupply: invoice.placeOfSupply, lines: [{ ...original, lineIndex: index, rate: l.rate,
          quantity: l.quantity, discountPercent: 0 }] });
      line = calculated;
      if (line.quantity > original.quantity) throw invalid('The adjustment quantity exceeds the original line.');
    }
    if (credit && components.some(k => line[k] > remaining[k])) throw invalid('Credit exceeds the remaining line amount or tax.', 409);
    if (credit && line.taxablePaise === remaining.taxablePaise && line.totalPaise !== remaining.totalPaise) {
      throw invalid('Choose the full remaining credit to include exact tax.');
    }
    for (const k of components) totals[k] = safe(totals[k] + line[k]);
    return line;
  });
  if (credit && state.remaining.reduce((n, l) => safe(n + l.taxablePaise), 0) === totals.taxablePaise) {
    totals.roundOffPaise = state.rounding;
    totals.totalPaise = safe(totals.totalPaise + state.rounding);
  } else if (credit && state.remaining.reduce((n, l) => safe(n + l.totalPaise), state.rounding) <= totals.totalPaise) {
    throw invalid('Choose a full remaining credit to account for invoice rounding.');
  }
  return { lines, totals };
}

async function relatedVoucher(actor, input, base, session) {
  const { kind } = base;
  const reversing = kind === 'REVERSAL';
  const target = await loadVoucher(actor, reversing ? input.reversalOf : input.invoiceId, session);
  if (target.kind === 'REVERSAL' || (!reversing && target.kind !== 'INVOICE')) throw invalid('Invalid voucher reference.');
  const invoice = target.kind === 'INVOICE' ? target : await loadVoucher(actor, String(target.invoiceId), session);
  const state = await billState(invoice, session);
  if (state.reversed.has(String(invoice._id)) || state.reversed.has(String(target._id))) throw invalid('Voucher already reversed.', 409);
  if (base.date < (state.rows.at(-1)?.date || invoice.date)) throw invalid('Use a date on or after the last posting for this bill.');
  const common = { ...base, invoiceId: invoice._id, invoiceNumber: invoice.number, invoiceDate: invoice.date,
    customer: invoice.customer, customerId: invoice.customerId, seller: invoice.seller,
    shippingAddress: invoice.shippingAddress, placeOfSupply: invoice.placeOfSupply };
  if (reversing) {
    if (await SalesSubmission.exists({ companyId: actor.companyId, voucherId: target._id, environment: 'production',
      status: { $in: ['PENDING','UNKNOWN','SUCCESS'] } }).session(session)) {
      throw invalid('This document has an active or uncertain government submission. Reconcile it before reversal.', 409);
    }
    const active = state.rows.filter(r => !r.reversedById && r.kind !== 'REVERSAL');
    if (target.kind === 'INVOICE' ? active.length : String(active.at(-1)?._id) !== String(target._id)) {
      throw invalid('Reverse the latest active payment or note first.', 409);
    }
    return { ...common, reversalOf: target._id, reversalOfNumber: target.number, paymentMode: target.paymentMode,
      salesSign: -target.salesSign, lines: target.lines, totals: target.totals, receivablePaise: -target.receivablePaise,
      journal: target.journal.map(({ account, debitPaise, creditPaise }) => ({ account, debitPaise: creditPaise, creditPaise: debitPaise })) };
  }
  if (kind === 'CREDIT_NOTE' || kind === 'DEBIT_NOTE') {
    const result = noteAmounts(invoice, state, input);
    const sign = kind === 'CREDIT_NOTE' ? -1 : 1;
    const receivablePaise = sign * result.totals.totalPaise;
    safe(state.balance + receivablePaise);
    return { ...common, ...result, salesSign: sign, receivablePaise,
      journal: salesJournal({ kind, totals: result.totals, sellerStateCode: invoice.seller.stateCode }) };
  }
  const amountPaise = parseAmountPaise(input.amount);
  const sign = kind === 'RECEIPT' ? -1 : 1;
  if (amountPaise > -sign * state.balance) throw invalid('Payment exceeds the outstanding balance or credit.', 409);
  return { ...common, paymentMode: input.paymentMode, lines: [], salesSign: 0, receivablePaise: amountPaise * sign,
    totals: { ...zeros, totalPaise: amountPaise }, journal: salesJournal({ kind, paymentMode: input.paymentMode, amountPaise }) };
}

// A bill-first voucher may exist when the dispatcher completes the load.
// Always offer the exact candidates before raising a second bill.
async function pendingMatches(actor, source, session) {
  const goods = source.lines.filter(line => line.itemId);
  if (!source.dispatchId || !goods.length) return [];
  const candidates = await SalesVoucher.aggregate([
    { $match: { companyId: new mongoose.Types.ObjectId(actor.companyId), customerId: source.customer._id,
      $and: goods.map(g => ({ lines: { $elemMatch: { itemId: new mongoose.Types.ObjectId(g.itemId),
        quantity: g.quantity, unit: g.unit } } })) } },
    ...awaitingDispatch(),
    { $match: { $expr: { $eq: [{ $size: { $filter: { input: '$lines', cond: { $ne: [{ $ifNull: ['$$this.itemId', null] }, null] } } } }, goods.length] } } },
    { $sort: { createdAt: -1, _id: -1 } }, { $limit: 5 }, { $project: { number: 1, date: 1 } },
  ]).session(session);
  return candidates;
}

async function prepare(actor, input, session, book) {
  const { kind, paymentMode } = input;
  if (!voucherKinds.includes(kind)) throw invalid('Select a sales voucher type.');
  const date = day(input.date);
  if (date <= book?.closedThrough) throw invalid('This sales period is closed.', 409);
  const base = { kind, date, notes: text(input.notes, 1000, ['REVERSAL','CREDIT_NOTE','DEBIT_NOTE'].includes(kind)),
    reference: text(input.reference, 100, paymentMode === 'BANK') };
  if (kind !== 'INVOICE') return relatedVoucher(actor, input, base, session);
  const source = await invoiceSource(actor, input, session);
  if (!['BANK','CASH','CREDIT'].includes(paymentMode)) throw invalid('Select cash, bank or credit.');
  const dueDate = paymentMode === 'CREDIT' ? day(input.dueDate, true) : date;
  if (dueDate < date) throw invalid('Due date precedes the invoice.');
  const placeOfSupply = validateStateCode(input.placeOfSupply);
  const { taxInclusive = false, roundOff = false } = input;
  const sellerStateCode = source.seller.stateCode;
  const { lines, ...totals } = calculateSale({ sellerStateCode, placeOfSupply, taxInclusive, roundOff, lines: source.lines });
  const journal = salesJournal({ kind, totals, sellerStateCode });
  if (paymentMode !== 'CREDIT') journal.push(...salesJournal({ kind: 'RECEIPT', paymentMode, amountPaise: totals.totalPaise }));
  const matches = await pendingMatches(actor, { ...source, lines }, session);
  return { ...base, ...source, paymentMode, dueDate, placeOfSupply, taxInclusive, roundOff, lines, totals, matches,
    salesSign: 1, receivablePaise: paymentMode === 'CREDIT' ? totals.totalPaise : 0, journal };
}

const token = (actor, data) => hash({ company: actor.companyId, user: actor.userId, data });
export async function previewSales(actor, input) {
  const book = await SalesBook.findById(actor.companyId).lean();
  const data = await prepare(actor, input, null, book);
  return { ...data, previewToken: token(actor, data) };
}

export async function postSales(actor, input) {
  const { companyId, userId: createdBy } = actor;
  const { previewToken, ...body } = input;
  const requestId = id(body.requestId);
  const requestHash = hash({ createdBy, body });
  return withSalesBook(actor, async (session, book) => {
    const prior = await SalesVoucher.findOne({ companyId, requestId }).session(session).lean();
    if (prior) {
      if (requestHash !== prior.requestHash) throw invalid('This request was already used for another voucher.', 409);
      return { _id: prior._id, number: prior.number };
    }
    const data = await prepare(actor, body, session, book);
    if (token(actor, data) !== previewToken) throw invalid('Review the current voucher amounts and parties before posting.', 409);
    const { matches, ...voucher } = data;
    if (matches?.length && input.confirmSeparateSale !== true) throw invalid('Check matching invoices awaiting dispatch first.', 409);
    const number = await numberFor(companyId, data.kind, data.date, session);
    const [posted] = await SalesVoucher.create([{ ...voucher, number, companyId, createdBy, requestId, requestHash }], { session });
    if (data.dispatchId) await assignDispatch(actor, posted._id, data.dispatchId, session);
    if (data.reversalOf && String(data.reversalOf) === String(data.invoiceId)) {
      await DispatchOrder.updateOne({ companyId, salesInvoiceId: data.invoiceId }, {
        $unset: { salesInvoiceId: '' }, $push: { billingHistory: { action: 'RELEASE', at: new Date(), invoiceId: data.invoiceId, by: createdBy } },
      }, { session });
    }
    return { _id: posted._id, number };
  });
}
