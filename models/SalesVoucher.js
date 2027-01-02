import mongoose from 'mongoose';

const { Schema } = mongoose;
const ref = (model, required = false) => ({ type: Schema.Types.ObjectId, ref: model, required });
const fields = definition => new Schema(definition, { _id: false, strict: 'throw' });
const amount = { type: Number, validate: Number.isSafeInteger, required: true };
const amounts = {
  taxablePaise: amount, discountPaise: amount, cgstPaise: amount, sgstPaise: amount,
  igstPaise: amount, totalPaise: amount,
};
const party = new Schema({
  _id: Schema.Types.ObjectId, name: String, gstin: String, stateCode: String, address: String,
  street: String, city: String, pin: String, netDays: Number,
}, { _id: false, strict: 'throw' });
const line = fields({
  lineIndex: Number, itemId: ref('ItemMaster'), sku: String, description: String,
  hsn: String, quantity: Number, unit: String, rate: Number, discountPercent: Number,
  gstRate: Number, ...amounts,
});
export const voucherKinds = ['INVOICE', 'CREDIT_NOTE', 'DEBIT_NOTE', 'RECEIPT', 'REFUND', 'REVERSAL'];
const schema = new Schema({
  companyId: ref('Company', true), createdBy: ref('User', true),
  requestId: { type: String, required: true }, requestHash: { type: String, required: true },
  number: { type: String, required: true, maxlength: 16 },
  date: { type: String, required: true }, dueDate: String,
  kind: { type: String, enum: voucherKinds, required: true },
  reference: String, notes: String, paymentMode: String,
  seller: party, customer: party, customerId: ref('Party', true), shippingAddress: String,
  dispatchId: ref('DispatchOrder'), billFirst: Boolean, dispatchReference: String, salesOrderNumber: String,
  vehicleNo: String, invoiceId: ref('SalesVoucher'), invoiceNumber: String, invoiceDate: String,
  reversalOf: ref('SalesVoucher'), reversalOfNumber: String, placeOfSupply: String,
  taxInclusive: Boolean, roundOff: Boolean, lines: [line],
  salesSign: { type: Number, required: true, enum: [-1, 0, 1] },
  receivablePaise: amount, totals: fields({ ...amounts, roundOffPaise: amount }),
  journal: [fields({ account: String, debitPaise: amount, creditPaise: amount })],
}, { timestamps: { createdAt: true, updatedAt: false }, versionKey: false, strict: 'throw' });

schema.index({ companyId: 1, number: 1 }, { unique: true });
schema.index({ companyId: 1, requestId: 1 }, { unique: true });
schema.index({ companyId: 1, reversalOf: 1 }, { unique: true, partialFilterExpression: { reversalOf: { $type: 'objectId' } } });
schema.index({ companyId: 1, date: -1, createdAt: -1 });
schema.index({ companyId: 1, customerId: 1, date: 1 });
schema.index({ companyId: 1, 'lines.itemId': 1, _id: -1 });
schema.index({ companyId: 1, invoiceId: 1, date: 1 });

function immutable() { throw new Error('Sales vouchers are immutable. Post a reversal.'); }
schema.pre('save', function checkNew() { if (!this.isNew) immutable(); });
for (const op of ['updateOne','updateMany','findOneAndUpdate','replaceOne','findOneAndReplace',
  'deleteOne','deleteMany','findOneAndDelete','bulkWrite']) schema.pre(op, immutable);
schema.pre('deleteOne', { document: true, query: false }, immutable);
schema.pre('validate', function balanced() {
  let net = 0n, receivable = 0n;
  for (const row of this.journal) {
    if (![row.debitPaise, row.creditPaise].every(Number.isSafeInteger)
      || row.debitPaise < 0 || row.creditPaise < 0 || Boolean(row.debitPaise) === Boolean(row.creditPaise)) {
      throw new Error('Invalid sales posting.');
    }
    const change = BigInt(row.debitPaise) - BigInt(row.creditPaise);
    net += change;
    if (row.account === 'RECEIVABLES') receivable += change;
  }
  if (this.journal.length < 2 || net || Number(receivable) !== this.receivablePaise) throw new Error('Unbalanced sales posting.');
});
export default mongoose.model('SalesVoucher', schema);

// One transaction guard per company serializes allocations, period locks and
// reversals, including when two cashiers submit against the same invoice.
export const SalesBook = mongoose.model('SalesBook', new Schema({
  _id: ref('Company', true), revision: { type: Number, default: 0 }, closedThrough: String,
  closures: [fields({ date: String, by: ref('User'), at: Date })],
}, { versionKey: false }));
