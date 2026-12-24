import mongoose from 'mongoose';
const { Schema } = mongoose;

// The deterministic key is also a durable in-flight claim. A timeout may have
// registered a real tax document, so it must never be retried automatically.
const submission = new Schema({
  _id: String,
  companyId: { type: Schema.Types.ObjectId, required: true },
  voucherId: { type: Schema.Types.ObjectId, required: true },
  environment: { type: String, enum: ['sandbox', 'production'], required: true },
  operation: { type: String, enum: ['IRN', 'EWB'], required: true },
  status: { type: String, enum: ['PENDING','UNKNOWN','SUCCESS','REJECTED'], required: true },
  attempts: [{ at: Date, by: Schema.Types.ObjectId, status: String, code: String, payload: Schema.Types.Mixed }],
  result: Schema.Types.Mixed,
}, { timestamps: true });
submission.index({ companyId: 1, voucherId: 1 });
export default mongoose.model('SalesSubmission', submission);
