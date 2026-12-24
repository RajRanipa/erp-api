import mongoose from 'mongoose';

const { Schema } = mongoose;
const itemRef = { type: Schema.Types.ObjectId, ref: 'ItemMaster', default: null };
// An unset HMI type keeps the option available for manual packing and sales.
const hmiPackingType = { type: Number, enum: [2, 3, 4, 5], default: null };
const priorRevision = new Schema({
  revision: { type: Number, required: true },
  hmiPackingType,
  packingItemId: itemRef,
  baseOnly: Boolean,
  outerItemId: itemRef,
  active: { type: Boolean, required: true },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  updatedAt: Date,
}, { _id: false });

const schema = new Schema({
  companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true, immutable: true },
  itemId: { type: Schema.Types.ObjectId, ref: 'ItemMaster', required: true, immutable: true },
  choiceCode: { type: Number, required: true, immutable: true },
  unitsPerPack: { type: Number, required: true, immutable: true, min: 1, validate: Number.isSafeInteger },
  hmiPackingType,
  packingItemId: itemRef,
  baseOnly: Boolean,
  outerItemId: itemRef,
  active: { type: Boolean, required: true },
  revision: { type: Number, required: true, default: 1 },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  history: { type: [priorRevision], select: false, default: [] },
}, { timestamps: true });

schema.index({ companyId: 1, itemId: 1, choiceCode: 1, unitsPerPack: 1 },
  { unique: true, name: 'uniq_item_packing_choice_capacity' });

schema.index({ companyId: 1, itemId: 1, hmiPackingType: 1, unitsPerPack: 1 }, {
  unique: true, partialFilterExpression: { active: true, hmiPackingType: { $type: 'number' } },
  name: 'uniq_active_item_hmi_packing_capacity',
});

// Existing installations retain their option IDs and numeric gateway index.
schema.index({ companyId: 1, itemId: 1, packingItemId: 1, unitsPerPack: 1 },
  { unique: true, partialFilterExpression: { packingItemId: { $type: 'objectId' } }, name: 'uniq_item_packing_material_capacity' });

export default mongoose.models.ItemPackingOption || mongoose.model('ItemPackingOption', schema);
