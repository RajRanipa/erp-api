import mongoose from 'mongoose';

const { Schema } = mongoose;
const ref = model => ({ type: Schema.Types.ObjectId, ref: model });

const materialSchema = new Schema({
  itemId: { ...ref('ItemMaster'), required: true },
  name: String,
  sku: String,
  family: String,
  chemicalGrade: String,
  weightKg: { type: Number, required: true },
}, { _id: false });

const feedSchema = new Schema({
  feedId: { type: String, ref: 'FurnaceFeed', required: true },
  date: { type: String, required: true },
  time: { type: String, default: null },
}, { _id: false });

const warehouseSnapshotSchema = new Schema({
  _id: { ...ref('Warehouse'), required: true },
  code: String,
  name: String,
}, { _id: false });

const entrySchema = new Schema({
  companyId: { ...ref('Company'), required: true, immutable: true },
  campaignId: { ...ref('Campaign'), required: true, immutable: true },
  by: { ...ref('User'), required: true, immutable: true },
  at: { type: Date, required: true },
  type: {
    type: String,
    enum: ['MIX', 'METER', 'GRADE', 'PAUSE', 'RESUME', 'OUTPUT'],
    required: true,
  },
  grade: { type: String, enum: ['1260', 'INTERMEDIATE', '1425'] },
  note: String,
  batchNo: String,
  date: String,
  time: String,
  materials: { type: [materialSchema], default: undefined },
  approvedShortsKg: Number,
  warehouseId: ref('Warehouse'),
  warehouse: warehouseSnapshotSchema,
  inventoryTransactionId: ref('InventoryTransaction'),
  inventoryTransactionNo: String,
  inventoryReversalTransactionId: ref('InventoryTransaction'),
  inventoryReversalTransactionNo: String,
  feed: feedSchema,
  meterRole: { type: String, enum: ['START', 'READING', 'END'] },
  kwh: Number,
  reason: String,
  outputType: { type: String, enum: ['BLANKET', 'BULK', 'ET', 'NC', 'MODULE_STRIP'] },
  itemId: ref('ItemMaster'),
  name: String,
  sku: String,
  uom: String,
  quantity: Number,
  weightKg: Number,
  outputWarehouseId: ref('Warehouse'),
  outputInventoryTransactionId: ref('InventoryTransaction'),
  outputInventoryTransactionNo: String,
  outputInventoryLotId: ref('InventoryLot'),
  stripDisposition: { type: String, enum: ['DIRECT_WIP', 'STOCK'] },
  productionOrderId: ref('ProductionOrder'),
  packagingItemId: ref('ItemMaster'),
  packagingWarehouseId: ref('Warehouse'),
  packagingQuantity: Number,
  outputPackagingInventoryTransactionId: ref('InventoryTransaction'),
  outputPackagingInventoryTransactionNo: String,
  reference: String,
  gatewayRef: String,
  idempotencyKey: { type: String, required: true, select: false },
  requestHash: { type: String, required: true, select: false },
  active: { type: Boolean, default: true, required: true },
  reconciledAt: Date,
  reconciledBy: ref('User'),
  reconcileReason: String,
  voidedAt: Date,
  voidedBy: ref('User'),
  voidReason: String,
}, { timestamps: true });

entrySchema.index({ companyId: 1, campaignId: 1, at: 1, _id: 1 });
entrySchema.index({ companyId: 1, type: 1, at: -1, _id: -1 });
entrySchema.index({ companyId: 1, type: 1, active: 1, 'feed.date': 1, at: 1 });
entrySchema.index({ companyId: 1, campaignId: 1, active: 1, type: 1, at: 1 });
entrySchema.index({ companyId: 1, campaignId: 1, idempotencyKey: 1 }, { unique: true });
entrySchema.index({ companyId: 1, campaignId: 1, batchNo: 1 }, {
  unique: true,
  partialFilterExpression: { type: 'MIX', active: true },
});
entrySchema.index({ companyId: 1, campaignId: 1, outputType: 1, reference: 1 }, {
  unique: true,
  partialFilterExpression: { type: 'OUTPUT', active: true },
});
entrySchema.index({ companyId: 1, productionOrderId: 1, itemId: 1 }, {
  partialFilterExpression: { stripDisposition: 'DIRECT_WIP', active: true },
});

export default mongoose.models.CampaignOperationEntry
  || mongoose.model('CampaignOperationEntry', entrySchema);
