import mongoose from 'mongoose';

const { Schema } = mongoose;
const schema = new Schema({
  companyId: { type: Schema.Types.ObjectId, required: true },
  actorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  action: { type: String, enum: ['hold', 'reject', 'reprint'], required: true },
  idempotencyKey: { type: String, required: true, maxlength: 100 },
  fingerprint: { type: String, required: true },
  serialNos: { type: [String], required: true },
  reason: { type: String, maxlength: 500, default: null },
  transactionId: { type: Schema.Types.ObjectId, ref: 'InventoryTransaction', default: null },
}, { timestamps: true });

schema.index({ companyId: 1, actorId: 1, idempotencyKey: 1 }, { unique: true });
export default mongoose.models.BlanketStockAction || mongoose.model('BlanketStockAction', schema);
