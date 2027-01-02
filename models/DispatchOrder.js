import mongoose from 'mongoose';

const { Schema } = mongoose;
const ref = model => ({ type: Schema.Types.ObjectId, ref: model, required: true });

const line = new Schema({
  salesLineIndex: { type: Number, min: 0 },
  itemId: ref('ItemMaster'),
  sku: String,
  name: String,
  quantity: { type: Number, required: true, min: 0.000001 },
  baseUom: String,
  serialTracked: Boolean,
  lotNo: String,
  packingKey: String,
  packingOptionId: { type: Schema.Types.ObjectId, ref: 'ItemPackingOption' },
  packingBomId: { type: Schema.Types.ObjectId, ref: 'ManufacturingRecipe' },
  approvedBaseKeys: { type: [String], default: undefined },
  packingOptionRevision: Number,
  packingItemId: { type: Schema.Types.ObjectId, ref: 'ItemMaster' },
  baseOnly: Boolean,
  choiceCode: Number,
  unitsPerPack: Number,
  packingLabel: String,
}, { _id: false });

const scan = new Schema({
  serialId: ref('InventorySerial'),
  itemId: ref('ItemMaster'),
  serialNo: { type: String, required: true },
  packingOptionId: { type: Schema.Types.ObjectId, ref: 'ItemPackingOption' },
  packingBomId: { type: Schema.Types.ObjectId, ref: 'ManufacturingRecipe' },
  scannedBy: ref('User'),
  at: { type: Date, default: Date.now },
}, { _id: false });

const order = new Schema({
  companyId: ref('Company'),
  warehouseId: ref('Warehouse'),
  assignedTo: ref('User'),
  createdBy: ref('User'),
  salesOrderId: { type: Schema.Types.ObjectId, ref: 'SalesOrder' },
  salesOrderNumber: String,
  salesInvoiceId: { type: Schema.Types.ObjectId, ref: 'SalesVoucher' },
  billingHistory: [{ invoiceId: { type: Schema.Types.ObjectId, ref: 'SalesVoucher' },
    action: { type: String, enum: ['LINK', 'RELEASE'] }, at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' } }],
  customerName: String,
  reference: { type: String, required: true },
  vehicleNo: { type: String, required: true },
  notes: { type: String, default: '' },
  status: { type: String, enum: ['ASSIGNED', 'COMPLETED', 'CANCELLED'], default: 'ASSIGNED' },
  lines: { type: [line], required: true },
  scans: { type: [scan], default: [] },
  transactionIds: [{ type: Schema.Types.ObjectId, ref: 'InventoryTransaction' }],
  completedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  completedAt: Date,
}, { timestamps: true, optimisticConcurrency: true });

order.index({ companyId: 1, assignedTo: 1, status: 1, createdAt: -1 });
order.index({ companyId: 1, createdAt: -1 });
order.index({ companyId: 1, salesOrderId: 1, createdAt: -1 });
order.index({ companyId: 1, 'lines.itemId': 1, _id: -1 });
order.index({ companyId: 1, 'lines.packingItemId': 1, _id: -1 },
  { partialFilterExpression: { 'lines.packingItemId': { $exists: true } } });
order.index({ companyId: 1, 'scans.itemId': 1, _id: -1 },
  { partialFilterExpression: { 'scans.itemId': { $exists: true } } });
order.index({ companyId: 1, status: 1, 'scans.serialId': 1 }, { partialFilterExpression: { status: 'ASSIGNED' } });
order.index({ companyId: 1, salesInvoiceId: 1 }, { unique: true, partialFilterExpression: { salesInvoiceId: { $type: 'objectId' } } });

// The built-in unique _id index protects cross-order dispatch even if optional
// application indexes are unavailable. The key is the immutable serial record ID.
const claim = new Schema({
  _id: ref('InventorySerial'),
  companyId: ref('Company'),
  orderId: ref('DispatchOrder'),
  // Historical claims have no state and represent completed dispatches.
  state: { type: String, enum: ['RESERVED', 'DISPATCHED'] },
}, { timestamps: true, versionKey: false });
claim.index({ companyId: 1, orderId: 1, state: 1 });

export const DispatchSerialClaim = mongoose.model('DispatchSerialClaim', claim);
export default mongoose.model('DispatchOrder', order);
