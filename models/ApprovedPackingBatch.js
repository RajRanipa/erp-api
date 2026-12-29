import mongoose from 'mongoose';

const { Schema } = mongoose;
const physicalPack = new Schema({
  packNo: { type: String, required: true },
  lotNo: { type: String, required: true },
  quantity: { type: Number, required: true },
  serialNos: { type: [String], required: true },
}, { _id: false });

const schema = new Schema({
  companyId: { type: Schema.Types.ObjectId, required: true },
  batchNo: { type: String, required: true },
  fingerprint: { type: String, required: true },
  actorId: { type: Schema.Types.ObjectId, ref: 'User' },
  quantity: { type: Number, required: true },
  packs: { type: [physicalPack], required: true },
}, { timestamps: true });

schema.index({ companyId: 1, batchNo: 1 }, { unique: true });

export default mongoose.models.ApprovedPackingBatch || mongoose.model('ApprovedPackingBatch', schema);
