import mongoose from 'mongoose';

const { Schema } = mongoose;
const itemRef = { type: Schema.Types.ObjectId, ref: 'ItemMaster', default: null };
const priorRevision = new Schema({
  revision: { type: Number, required: true },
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

// Existing installations retain their option IDs and numeric gateway index.
schema.index({ companyId: 1, itemId: 1, packingItemId: 1, unitsPerPack: 1 },
  { unique: true, partialFilterExpression: { packingItemId: { $type: 'objectId' } }, name: 'uniq_item_packing_material_capacity' });

export default mongoose.models.ItemPackingOption || mongoose.model('ItemPackingOption', schema);
