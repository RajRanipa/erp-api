import mongoose from 'mongoose';

const { Schema } = mongoose;
const ref = (model, required = true) => ({ type: Schema.Types.ObjectId, ref: model, required });
const fulfillmentStatuses = ['AVAILABLE', 'NEEDS_PACKING', 'IN_PRODUCTION', 'IN_PRODUCTION_QUEUE', 'NEEDS_PRODUCTION_PLANNING'];
const fulfillmentStatus = { type: String, enum: fulfillmentStatuses };
const reservation = new Schema({
  balanceId: ref('InventoryBalance'),
  lotId: ref('InventoryLot'),
  warehouseId: ref('Warehouse'),
  quantity: { type: Number, required: true, min: 0.000001 },
}, { _id: false });
const line = new Schema({
  itemId: ref('ItemMaster'), name: String, sku: String, baseUom: String,
  attributes: [Schema.Types.Mixed],
  quantity: { type: Number, required: true, min: 0.000001 },
  serialTracked: Boolean,
  packingOptionId: { type: Schema.Types.ObjectId, ref: 'ItemPackingOption' },
  packingBomId: ref('ManufacturingRecipe', false),
  approvedBaseKeys: { type: [String], default: undefined },
  packingOptionRevision: Number,
  packingItemId: ref('ItemMaster', false),
  baseOnly: Boolean,
  choiceCode: Number,
  unitsPerPack: Number,
  packingLabel: String,
  fulfillmentStatusAtSubmission: fulfillmentStatus,
  reservations: { type: [reservation], default: undefined },
}, { _id: false });

const order = new Schema({
  companyId: ref('Company'),
  number: { type: String, required: true },
  customerId: ref('Party'),
  customerName: { type: String, required: true },
  requiresCustomerSetup: { type: Boolean, default: false },
  createdBy: ref('User'),
  dispatchOrderId: { ...ref('DispatchOrder', false), default: null },
  cancelledAt: { type: Date, default: null },
  cancelledBy: ref('User', false),
  boardPlanningVersion: { type: Number, select: false },
  requestedDispatchDate: String,
  transportName: String,
  vehicleNo: String,
  notes: String,
  fulfillmentStatusAtSubmission: fulfillmentStatus,
  lines: { type: [line], required: true },
}, { timestamps: true });

order.index({ companyId: 1, number: 1 }, { unique: true });
order.index({ companyId: 1, createdAt: -1 });
order.index({ companyId: 1, createdBy: 1, createdAt: -1 });
order.index({ companyId: 1, dispatchOrderId: 1, cancelledAt: 1 });
export default mongoose.model('SalesOrder', order);
