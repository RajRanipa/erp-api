import mongoose from 'mongoose';

const { Schema } = mongoose;

const electricityReadingSchema = new Schema({
  companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true, immutable: true },
  by: { type: Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
  meterCode: { type: String, default: 'PGVCL_MAIN', required: true, immutable: true },
  source: { type: String, default: 'MANUAL', required: true, immutable: true },
  date: { type: String, required: true, immutable: true },
  // Existing AM/PM pairs predate daily recording and stay in the register.
  daily: { type: Boolean, immutable: true },
  slot: { type: String, enum: ['AM', 'PM'], required: true, immutable: true },
  readAt: { type: Date, required: true, immutable: true },
  kwh: { type: Number, required: true, min: 0 },
  kvarh: { type: Number, required: true, min: 0 },
  kvah: { type: Number, required: true, min: 0 },
  pf: { type: Number, default: null },
  md: { type: Number, min: 0, default: null },
}, { timestamps: true });

electricityReadingSchema.index({ companyId: 1, date: 1, slot: 1 }, { unique: true });
electricityReadingSchema.index({ companyId: 1, meterCode: 1, date: 1 }, {
  unique: true, partialFilterExpression: { daily: true },
});
electricityReadingSchema.index({ companyId: 1, readAt: 1 });

export default mongoose.models.ElectricityReading
  || mongoose.model('ElectricityReading', electricityReadingSchema, 'electricityreadings');
