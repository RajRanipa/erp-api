import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  _id: String,
  companyId: { type: mongoose.Schema.Types.ObjectId, required: true },
  source: { type: String, enum: ['gateway', 'inventory', 'production', 'backend', 'bom', 'packing', 'blanket_quality',
    'board_orders', 'board_release', 'board_mixing', 'board_drawing_planned', 'board_drawing', 'board_drying', 'board_edging', 'board_packing',
    'board_packed', 'board_rejects'], required: true },
  channel: { type: String, enum: ['email', 'push'], required: true },
  title: { type: String, required: true },
  body: { type: String, required: true },
  html: String,
  attempts: { type: Number, default: 0 },
  emailedUsers: [mongoose.Schema.Types.ObjectId],
  pushedDevices: [String],
  recipientIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
  reportShift: { type: String, enum: ['DAY', 'NIGHT'] },
  reportDate: String,
  nextAttemptAt: Date,
  doneAt: Date,
  failedAt: Date,
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

schema.index({ nextAttemptAt: 1, channel: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model('OperationsAlert', schema);
