import mongoose from 'mongoose';

const { Schema } = mongoose;

const furnaceFeedSchema = new Schema({
  _id: { type: String, required: true },
  companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true },
  by: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  batchIds: [{ type: Schema.Types.ObjectId, ref: 'CampaignOperationEntry' }],
  date: { type: String, required: true },
  time: { type: String, default: null },
}, { timestamps: true });

export default mongoose.models.FurnaceFeed || mongoose.model('FurnaceFeed', furnaceFeedSchema);
