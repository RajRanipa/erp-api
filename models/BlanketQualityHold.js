import mongoose from 'mongoose';

const { Schema } = mongoose;
const schema = new Schema({
  companyId: { type: Schema.Types.ObjectId, required: true },
  serialId: { type: Schema.Types.ObjectId, ref: 'InventorySerial', required: true },
  serialNo: { type: String, required: true },
  itemId: { type: Schema.Types.ObjectId, ref: 'ItemMaster', required: true },
  warehouseId: { type: Schema.Types.ObjectId, ref: 'Warehouse', required: true },
  lotId: { type: Schema.Types.ObjectId, ref: 'InventoryLot', required: true },
  reason: { type: String, required: true, maxlength: 500 },
  requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  requestTransactionId: { type: Schema.Types.ObjectId, ref: 'InventoryTransaction', required: true },
  status: { type: String, enum: ['OPEN', 'RELEASED', 'REJECTED'], default: 'OPEN', required: true },
  resolutionReason: { type: String, maxlength: 500, default: null },
  resolvedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  resolvedAt: { type: Date, default: null },
  resolutionTransactionId: { type: Schema.Types.ObjectId, ref: 'InventoryTransaction', default: null },
}, { timestamps: true, optimisticConcurrency: true });

schema.index({ companyId: 1, status: 1, createdAt: 1, _id: 1 });
schema.index({ companyId: 1, serialId: 1 }, { unique: true, partialFilterExpression: { status: 'OPEN' } });
export default mongoose.models.BlanketQualityHold || mongoose.model('BlanketQualityHold', schema);
