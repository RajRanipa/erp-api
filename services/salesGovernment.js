import { DateTime } from 'luxon';
import mongoose from 'mongoose';
import SalesSubmission from '../models/SalesSubmission.js';
import SalesVoucher from '../models/SalesVoucher.js';
import { invalid, text } from './salesSources.js';
import { loadVoucher, withSalesBook } from './salesVoucherService.js';
import { nicStatus, submitNic } from './nicEinvoice.js';

const types = { INVOICE: 'INV', CREDIT_NOTE: 'CRN', DEBIT_NOTE: 'DBN' };
const units = new Map(Object.entries({
  roll: 'ROL', rolls: 'ROL', rol: 'ROL', kg: 'KGS', kgs: 'KGS', m: 'MTR', mtr: 'MTR', sqm: 'SQM',
  nos: 'NOS', piece: 'PCS', pieces: 'PCS', pcs: 'PCS', pc: 'PCS', bag: 'BAG', bags: 'BAG', box: 'BOX',
  litre: 'LTR', ltr: 'LTR', ton: 'TON', unit: 'UNT', units: 'UNT', set: 'SET', pair: 'PRS',
}));
const date = day => day.split('-').reverse().join('/');
const money = amount => amount / 100;
const key = (voucher, environment, operation) => [voucher.companyId, voucher._id, environment, operation].join('/');
function party(row) {
  if (!row.gstin || !row.pin || !row.city || !row.street || row.street.length > 100 || row.city.length > 50 || row.name.length > 100) {
    throw invalid('NIC submission requires registered parties with valid names, streets, cities and PINs.');
  }
  return { Gstin: row.gstin, LglNm: row.name, Addr1: row.street, Loc: row.city, Pin: Number(row.pin), Stcd: row.stateCode };
}

// NIC INV-01 v1.1. Amounts come from immutable booked lines. Inclusive
// discounts are converted to their pre-tax equivalent before transmission.
export function irnPayload(voucher) {
  const { kind, seller, customer, placeOfSupply, totals, lines } = voucher;
  if (!types[kind] || !customer.gstin || seller.gstin === customer.gstin) throw invalid('Choose a domestic B2B invoice or tax note.');
  if (voucher.shippingAddress !== customer.address) throw invalid('Separate ship-to details require manual review. No document was sent.');
  return {
    Version: '1.1', TranDtls: { TaxSch: 'GST', SupTyp: 'B2B', RegRev: 'N', IgstOnIntra: 'N' },
    DocDtls: { Typ: types[kind], No: voucher.number, Dt: date(voucher.date) },
    SellerDtls: party(seller), BuyerDtls: { ...party(customer), Pos: placeOfSupply },
    ...(voucher.invoiceNumber && { RefDtls: { PrecDocDtls: [{ InvNo: voucher.invoiceNumber, InvDt: date(voucher.invoiceDate) }] } }),
    ItemList: lines.map((l, i) => {
      const service = !l.itemId;
      const unit = units.get(l.unit.trim().toLowerCase()) || (service || l.unit === 'value' ? 'OTH' : null);
      if (!unit || l.description.length > 300 || Number(l.quantity.toFixed(3)) !== l.quantity) {
        throw invalid('Review unit, quantity precision and description on line ' + (i + 1) + ' for NIC.');
      }
      const discount = voucher.taxInclusive ? Math.round(l.discountPaise * 100 / (100 + l.gstRate)) : l.discountPaise;
      const gross = money(l.taxablePaise + discount);
      const unitPrice = Number((gross / l.quantity).toFixed(3));
      if (unitPrice <= 0 || Math.abs(unitPrice * l.quantity - gross) > 0.01) throw invalid('NIC unit price precision would change the line value. Review billing.');
      return {
        SlNo: String(i + 1), PrdDesc: l.description, IsServc: service ? 'Y' : 'N', HsnCd: l.hsn,
        Qty: l.quantity, Unit: unit, UnitPrice: unitPrice, TotAmt: gross, Discount: money(discount), AssAmt: money(l.taxablePaise),
        GstRt: l.gstRate, IgstAmt: money(l.igstPaise), CgstAmt: money(l.cgstPaise), SgstAmt: money(l.sgstPaise),
        TotItemVal: money(l.totalPaise),
      };
    }),
    ValDtls: { AssVal: money(totals.taxablePaise), CgstVal: money(totals.cgstPaise), SgstVal: money(totals.sgstPaise),
      IgstVal: money(totals.igstPaise), RndOffAmt: money(totals.roundOffPaise), TotInvVal: money(totals.totalPaise) },
  };
}

export function ewbPayload(voucher, irn, input) {
  if (voucher.kind !== 'INVOICE' || !voucher.lines.some(l => l.itemId) || !irn) throw invalid('Generate an IRN for a goods invoice first.');
  const vehicle = text(input.vehicle, 20, true).replace(/[\s-]/g, '').toUpperCase();
  const transporter = text(input.transporter, 15).toUpperCase();
  if (!/^[A-Z0-9]{4,20}$/.test(vehicle) || (transporter && !/^\d{2}[A-Z0-9]{13}$/.test(transporter))
    || !Number.isInteger(input.distance) || input.distance < 0 || input.distance > 4000 || !['O','R'].includes(input.vehicleType)) {
    throw invalid('Check road vehicle, vehicle type, transporter ID and distance in km.');
  }
  return { Irn: irn, TransMode: '1', Distance: input.distance, VehNo: vehicle, VehType: input.vehicleType,
    ...(transporter && { TransId: transporter }) };
}

function nicDate(value) {
  if (!value) return undefined;
  const zone = 'Asia/Kolkata';
  for (const format of ['yyyy-MM-dd HH:mm:ss','dd/MM/yyyy HH:mm:ss','dd/MM/yyyy hh:mm:ss a','dd/MM/yyyy hh:mm a']) {
    const d = DateTime.fromFormat(value, format, { zone });
    if (d.isValid) return d.toISO();
  }
  throw invalid('Unexpected NIC timestamp.', 502);
}
function resultFields(operation, data) {
  if (operation === 'IRN') {
    if (!/^[a-f0-9]{64}$/i.test(data.Irn) || data.Status !== 'ACT' || !data.AckNo || !data.AckDt
      || !data.SignedQRCode || !data.SignedInvoice) throw invalid('Incomplete NIC response.', 502);
    return { irn: data.Irn, ackNo: String(data.AckNo), ackDate: nicDate(data.AckDt), signedQRCode: data.SignedQRCode };
  }
  if (!/^\d{12,14}$/.test(String(data.EwbNo)) || !data.EwbDt) throw invalid('Incomplete e-way bill response.', 502);
  return { ewbNo: String(data.EwbNo), ewbDate: nicDate(data.EwbDt), validTill: nicDate(data.EwbValidTill) };
}

export async function governmentStatus(voucher) {
  if (!types[voucher.kind]) return undefined;
  const config = nicStatus(voucher.seller.gstin, voucher.companyId);
  const docs = await SalesSubmission.find({ companyId: voucher.companyId, voucherId: voucher._id })
    .select('operation environment status result updatedAt').lean();
  // A registered production document remains printable even if the server's
  // credentials are rotated or disabled later.
  const environment = docs.some(d => d.environment === 'production' && d.status !== 'REJECTED')
    ? 'production' : config.environment;
  const status = { environment, configured: config.configured && config.environment === environment };
  for (const d of docs.filter(row => row.environment === environment)) {
    status[d.operation.toLowerCase()] = { status: d.status, updatedAt: d.updatedAt,
      ...(d.status === 'SUCCESS' && resultFields(d.operation, d.result)) };
  }
  return status;
}

export async function submitGovernment(actor, voucherId, input) {
  const { operation } = input;
  if (!['IRN','EWB'].includes(operation)) throw invalid('Select IRN or e-way bill.');
  const { companyId, userId } = actor;
  const claim = await withSalesBook(actor, async session => {
    const voucher = await loadVoucher(actor, voucherId, session);
    const { gstin } = voucher.seller;
    const { configured, environment } = nicStatus(gstin, companyId);
    if (!configured) throw invalid('NIC API access is not configured for this GSTIN.', 503);
    if (input.confirmNumber !== voucher.number || input.environment !== environment) throw invalid('Confirm the voucher number and NIC environment.');
    if (await SalesVoucher.exists({ companyId, reversalOf: voucher._id }).session(session)) throw invalid('Reversed vouchers cannot be submitted.', 409);
    const _id = key(voucher, environment, operation);
    const prior = await SalesSubmission.findById(_id).session(session).lean();
    if (prior && prior.status !== 'REJECTED') throw invalid('Already submitted. Check government status before continuing.', 409);
    const irn = operation === 'EWB' && await SalesSubmission.findOne({
      _id: key(voucher, environment, 'IRN'), status: 'SUCCESS',
    }).session(session).lean();
    const payload = operation === 'IRN' ? irnPayload(voucher) : ewbPayload(voucher, irn?.result?.Irn, input);
    const attemptId = new mongoose.Types.ObjectId();
    await SalesSubmission.updateOne({ _id }, { $set: { companyId, voucherId, environment, operation, status: 'PENDING' },
      $push: { attempts: { _id: attemptId, at: new Date(), by: userId, status: 'PENDING', payload } } },
    { session, upsert: true });
    return { _id, attemptId, payload, gstin };
  });

  // Never run an external side effect inside MongoDB's retriable callback.
  const finish = async (status, code, result) => {
    const saved = await SalesSubmission.updateOne({ _id: claim._id, 'attempts._id': claim.attemptId, status: 'PENDING' },
      { $set: { status, 'attempts.$.status': status, 'attempts.$.code': code, ...(result && { result }) } },
      { writeConcern: { w: 'majority' } });
    if (!saved.modifiedCount) throw invalid('Submission requires reconciliation.', 409);
  };
  let result;
  try {
    result = await submitNic(claim.gstin, operation, claim.payload, companyId);
    resultFields(operation, result);
  } catch (error) {
    const rejected = ['NIC_NOT_CONFIGURED','NIC_AUTH_FAILED','NIC_INVALID_REQUEST','NIC_REJECTED'].includes(error.code);
    await finish(rejected ? 'REJECTED' : 'UNKNOWN', rejected ? error.code : 'NIC_OUTCOME_UNKNOWN');
    if (rejected) throw error;
    throw invalid('NIC outcome unknown. Verify on the portal before taking further action.', 502);
  }
  await finish('SUCCESS', 'OK', result);
  return { status: 'SUCCESS', ...resultFields(operation, result) };
}
