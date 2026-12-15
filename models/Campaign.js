


import mongoose from 'mongoose';

const targetAttributeSchema = new mongoose.Schema({
  code: String,
  normalizedValue: String,
  displayValue: String,
  unit: String,
  valueString: String,
  valueNumber: Number,
  valueBoolean: Boolean,
  valueDate: Date,
  valueRef: { type: mongoose.Schema.Types.ObjectId, ref: 'ItemMaster' },
}, { _id: false });

const targetFamilySchema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, required: true },
  code: String,
  name: String,
}, { _id: false });

const targetSchema = new mongoose.Schema({
  itemId: { type: mongoose.Schema.Types.ObjectId, ref: 'ItemMaster', required: true },
  sku: String,
  name: String,
  uom: String,
  type: String,
  quantity: { type: Number, required: true, min: 0 },
  priority: { type: Number, enum: [1, 2, 3], default: 2 },
  familyId: { type: targetFamilySchema, default: undefined },
  attributes: { type: [targetAttributeSchema], default: undefined },
}, { _id: false });

const planRevisionSchema = new mongoose.Schema({
  revision: { type: Number, required: true },
  at: { type: Date, required: true },
  by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  note: { type: String, default: '' },
  targets: [targetSchema],
}, { _id: false });

const campaignSchema = mongoose.Schema(
  {
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Company',
      required: true,
      immutable: true,
      index: true,
    },
    name: { type: String, required: true, trim: true },
    startDate: { type: Date, required: true },
    endDate: { type: Date },
    status: {
      type: String,
      enum: ["PLANNED", "RUNNING", "COMPLETED"],
      default: "PLANNED"
    },
    totalRawIssued: { type: Number, default: 0 }, // in kg
    totalBlanketRollsProduced: { type: Number, default: 0 }, // in rolls 
    totalBulkKgProduced: { type: Number, default: 0 }, // in kg
    totalFiberProduced: { type: Number, default: 0 }, // bulk + blanket + rejects in kg
    totalGoodFiberProduced: { type: Number, default: 0 }, // bulk + blanket in kg
    totalRejectedFiber: { type: Number, default: 0 }, // in kg
    meltReturns: { type: Number, default: 0 }, // kg of melt returned
    // Each revision is a complete target snapshot, including removed lines.
    operationsPlan: {
      revision: { type: Number, default: 0 },
      history: [planRevisionSchema],
    },
    operationsEntryVersion: { type: Number, default: 0 },
    remarks: { type: String },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" }
  }, {
  timestamps: true
}
);

campaignSchema.index({ companyId: 1, startDate: 1 });

campaignSchema.index(
  { companyId: 1, status: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: "RUNNING"
    }
  }
);

export default mongoose.model('Campaign', campaignSchema);

// at one time i want only one campaign running is this possible ??
