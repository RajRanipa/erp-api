import mongoose from 'mongoose';

const { Schema } = mongoose;
const schema = new Schema({
  _id: { type: Schema.Types.ObjectId, ref: 'Company' },
  recipientIds: [{ type: Schema.Types.ObjectId, ref: 'User' }],
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

export default mongoose.models.ProductionReportSettings
  || mongoose.model('ProductionReportSettings', schema);
