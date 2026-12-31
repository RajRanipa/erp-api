import mongoose from 'mongoose';

const { Schema } = mongoose;
const schema = new Schema({
  companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true, immutable: true },
  batchNo: { type: String, required: true, immutable: true },
  idempotencyKey: { type: String, required: true, immutable: true, select: false },
  sourceType: { type: String, enum: ['NC_ROLL', 'ET'], required: true, immutable: true },
  grade: { type: String, enum: ['1260', '1425'], required: true, immutable: true },
  outputWeightKg: { type: Number, required: true, min: 0.000001, immutable: true },
  status: { type: String, enum: ['PENDING_INPUT_RECONCILIATION', 'POSTED'], default: 'PENDING_INPUT_RECONCILIATION' },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  reconciledBy: { type: Schema.Types.ObjectId, ref: 'User' },
  reconciledAt: Date,
  reconciliationFingerprint: { type: String, select: false },
  inventoryTransactionId: { type: Schema.Types.ObjectId, ref: 'InventoryTransaction' },
}, { timestamps: true, optimisticConcurrency: true });

schema.index({ companyId: 1, batchNo: 1 }, { unique: true });
schema.index({ companyId: 1, idempotencyKey: 1 }, { unique: true });
schema.index({ companyId: 1, status: 1, _id: -1 });

export default mongoose.models.ChoppingBatch || mongoose.model('ChoppingBatch', schema);
