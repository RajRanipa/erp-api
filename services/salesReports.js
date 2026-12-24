import { DateTime } from 'luxon';
import mongoose from 'mongoose';
import SalesVoucher, { voucherKinds } from '../models/SalesVoucher.js';
import { AppError } from '../utils/errorHandler.js';

const zone = 'Asia/Kolkata';
const pageSize = 50;
const views = ['register', 'pending', 'outstanding', 'journal', 'trial', 'ledger', 'gst'];
const invalid = message => new AppError(message, { statusCode: 400, code: 'INVALID_SALES_REPORT' });
const chronology = { date: 1, createdAt: 1, _id: 1 };
const voucher = {
  number: 1, date: 1, dueDate: 1, createdAt: 1, kind: 1, customerId: 1,
  'customer.name': 1, 'customer.gstin': 1, invoiceId: 1, invoiceNumber: 1,
  reversalOf: 1, reversalOfNumber: 1, paymentMode: 1, salesSign: 1, totals: 1, receivablePaise: 1,
};
const saleFields = ['taxablePaise', 'discountPaise', 'cgstPaise', 'sgstPaise', 'igstPaise', 'totalPaise'];
const sum = value => ({ $sum: { $toLong: value } });
const sums = keys => Object.fromEntries(keys.map(key => [key, sum('$' + key)]));
const signed = (path, keys) => Object.fromEntries(keys.map(key =>
  [key, sum({ $multiply: ['$salesSign', '$' + path + '.' + key] })]));
const tax = { $add: ['$cgstPaise', '$sgstPaise', '$igstPaise'] };
const drCr = sums(['debitPaise', 'creditPaise']);

function id(value) {
  if (value instanceof mongoose.Types.ObjectId) return value;
  if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) throw invalid('Invalid company or customer.');
  return new mongoose.Types.ObjectId(value);
}

function date(value) {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !DateTime.fromISO(value, { zone }).isValid) {
    throw invalid('Enter a valid report date.');
  }
  return value;
}

function searchFilter(search) {
  if (typeof search !== 'string' || search.length > 100) throw invalid('Use up to 100 characters for search.');
  if (!search.trim()) return {};
  const regex = new RegExp(search.trim().replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'), 'i');
  return { $or: [{ number: regex }, { invoiceNumber: regex }, { 'customer.name': regex }, { 'customer.gstin': regex }] };
}

// Keep payments, notes and reversals in the bill balance even when the user
// searches for just the invoice number. Each row uses the original bill date.
function outstanding(asOf, search) {
  return {
    stages: [
      { $project: voucher },
      { $group: {
        _id: { $ifNull: ['$invoiceId', '$_id'] },
        invoice: { $max: { $cond: [{ $eq: ['$kind', 'INVOICE'] }, '$$ROOT', null] } },
        balancePaise: sum('$receivablePaise'),
      } },
      { $match: { balancePaise: { $ne: 0 }, invoice: { $ne: null } } },
      { $replaceWith: { $mergeObjects: ['$invoice', { balancePaise: '$balancePaise' }] } },
      { $match: search },
      { $set: { overdueDays: { $cond: [
        { $gt: ['$balancePaise', 0] },
        { $max: [0, { $dateDiff: {
          startDate: { $toDate: { $ifNull: ['$dueDate', '$date'] } }, endDate: { $toDate: asOf }, unit: 'day',
        } }] }, 0,
      ] } } },
    ],
    sort: { dueDate: 1, ...chronology },
    summary: {
      debtorPaise: sum({ $max: [0, '$balancePaise'] }),
      creditPaise: sum({ $max: [0, { $multiply: [-1, '$balancePaise'] }] }),
      overduePaise: sum({ $cond: [{ $gt: ['$overdueDays', 0] }, '$balancePaise', 0] }),
      netPaise: sum('$balancePaise'),
    },
  };
}

function ledger() {
  const receivables = key => ({ $sum: { $map: {
    input: '$journal', as: 'entry',
    in: { $cond: [{ $eq: ['$$entry.account', 'RECEIVABLES'] }, '$$entry.' + key, 0] },
  } } });
  return {
    stages: [
      { $project: { ...voucher, debitPaise: receivables('debitPaise'), creditPaise: receivables('creditPaise') } },
      // Apply the start date and pagination after carrying the opening balance.
      { $setWindowFields: { sortBy: chronology, output: {
        balancePaise: { ...sum('$receivablePaise'), window: { documents: ['unbounded', 'current'] } },
      } } },
    ],
    sort: chronology,
    summary: drCr,
  };
}

export function awaitingDispatch() {
  return [
    { $match: { kind: 'INVOICE', billFirst: true } },
    { $lookup: { from: 'dispatchorders', localField: '_id', foreignField: 'salesInvoiceId',
      let: { company: '$companyId' }, pipeline: [{ $match: { $expr: { $eq: ['$companyId', '$$company'] } } }, { $project: { _id: 1 } }], as: 'dispatch' } },
    { $lookup: { from: 'salesvouchers', localField: '_id', foreignField: 'reversalOf',
      let: { company: '$companyId' }, pipeline: [{ $match: { $expr: { $eq: ['$companyId', '$$company'] } } }, { $project: { _id: 1 } }], as: 'reversal' } },
    { $match: { 'dispatch.0': { $exists: false }, 'reversal.0': { $exists: false } } },
  ];
}

function report(view, asOf, search) {
  if (view === 'outstanding') return outstanding(asOf, search);
  if (view === 'ledger') return ledger();
  if (view === 'gst') return {
    stages: [
      { $match: { salesSign: { $in: [1, -1] } } },
      { $unwind: '$lines' },
      { $group: { _id: { hsn: '$lines.hsn', gstRate: '$lines.gstRate' }, ...signed('lines', saleFields) } },
      { $set: { hsn: '$_id.hsn', gstRate: '$_id.gstRate', taxPaise: tax } },
      { $unset: '_id' },
    ],
    sort: { hsn: 1, gstRate: 1 },
    summary: sums([...saleFields, 'taxPaise']),
  };
  if (view === 'trial') return {
    stages: [
      { $unwind: '$journal' },
      { $group: { _id: '$journal.account', debitPaise: sum('$journal.debitPaise'), creditPaise: sum('$journal.creditPaise') } },
      { $project: {
        _id: 0, account: '$_id', debitPaise: 1, creditPaise: 1,
        balancePaise: { $subtract: ['$debitPaise', '$creditPaise'] },
      } },
    ],
    sort: { account: 1 },
    summary: drCr,
  };
  if (view === 'journal') return {
    stages: [
      { $unwind: { path: '$journal', includeArrayIndex: 'posting' } },
      { $project: {
        ...voucher, posting: 1, account: '$journal.account', debitPaise: '$journal.debitPaise', creditPaise: '$journal.creditPaise',
      } },
    ],
    sort: { ...chronology, posting: 1 },
    summary: drCr,
  };
  const pending = view === 'pending' ? awaitingDispatch() : [];
  return {
    stages: [...pending, { $project: voucher }],
    sort: { date: -1, createdAt: -1, _id: -1 },
    summary: { ...signed('totals', [...saleFields, 'roundOffPaise']), receivablePaise: sum('$receivablePaise') },
  };
}

function checkAmounts(row) {
  for (const [key, value] of Object.entries(row)) {
    if (key.endsWith('Paise') && !Number.isSafeInteger(value)) throw invalid('Report amount is too large. Narrow the date range.');
  }
}

export async function salesReport(actor, query = {}) {
  const { view = 'register', page = 1, customerId, kind } = query;
  if (!views.includes(view)) throw invalid('Unknown sales report.');
  if (!['string', 'number'].includes(typeof page) || !/^[1-9]\d{0,6}$/.test(String(page))) throw invalid('Enter a valid page.');
  const from = date(query.from);
  const to = date(query.to) ?? (view === 'outstanding' ? DateTime.now().setZone(zone).toISODate() : null);
  if (view !== 'outstanding' && from && to && from > to) throw invalid('Start date must be on or before end date.');
  const search = searchFilter(query.search ?? '');
  const filter = { companyId: id(actor.companyId) };
  if (customerId || view === 'ledger') filter.customerId = id(customerId);
  if (view === 'register' && kind) {
    if (!voucherKinds.includes(kind)) throw invalid('Unknown sales voucher type.');
    filter.kind = kind;
  }
  if (view !== 'ledger' && view !== 'outstanding') {
    Object.assign(filter, search);
    if (from) filter.date = { $gte: from };
  }
  if (to) filter.date = { ...filter.date, $lte: to };

  const config = report(view, to, search);
  const carry = view === 'ledger' && from;
  const period = carry ? [{ $match: { date: { $gte: from } } }] : [];
  const [result] = await SalesVoucher.aggregate([
    { $match: filter },
    ...config.stages,
    { $facet: {
      rows: [...period, { $sort: config.sort }, { $skip: (Number(page) - 1) * pageSize }, { $limit: pageSize }],
      metrics: [...period, { $group: { _id: null, total: { $sum: 1 }, ...config.summary } }],
      ...(carry && { opening: [
        { $match: { date: { $lt: from } } },
        { $group: { _id: null, openingPaise: sum('$receivablePaise') } },
      ] }),
    } },
  ]);

  const metrics = result.metrics[0];
  const summary = Object.fromEntries(Object.keys(config.summary).map(key => [key, metrics?.[key] ?? 0]));
  if (view === 'outstanding') summary.asOf = to;
  if (view === 'ledger') summary.openingPaise = result.opening?.[0]?.openingPaise ?? 0;
  checkAmounts(summary);
  if (['register', 'pending'].includes(view)) summary.taxPaise = summary.cgstPaise + summary.sgstPaise + summary.igstPaise;
  if (view === 'ledger') summary.closingPaise = summary.openingPaise + (summary.debitPaise - summary.creditPaise);
  checkAmounts(summary);
  result.rows.forEach(checkAmounts);
  return { rows: result.rows, total: metrics?.total ?? 0, page: Number(page), summary };
}
