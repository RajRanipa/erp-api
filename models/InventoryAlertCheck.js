import mongoose from 'mongoose';

// One outstanding check per immutable stock transaction. The worker only
// changes this small queue, never the posted ledger or the serials.
const schema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, ref: 'InventoryTransaction', required: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, required: true },
  queuedAt: { type: Date, required: true },
  nextAttemptAt: { type: Date, required: true },
  attempts: { type: Number, default: 0 },
}, { versionKey: false });

schema.index({ nextAttemptAt: 1, _id: 1 });

export default mongoose.models.InventoryAlertCheck
  || mongoose.model('InventoryAlertCheck', schema, 'inventoryalertchecks');
