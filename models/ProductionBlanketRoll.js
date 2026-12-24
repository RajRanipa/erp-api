import mongoose from "mongoose";
const { Schema } = mongoose;

const dimensionField = { type: Number, required: true, min: 1, validate: Number.isSafeInteger };
const GatewayDimensionsSchema = new Schema(
  { length: dimensionField, width: dimensionField, thickness: dimensionField },
  { _id: false }
);
const plcInt = { type: Number, min: -32768, max: 32767, validate: Number.isInteger, immutable: true };
const PackingSelectionSchema = new Schema({
  status: { type: String, required: true, enum: ['PENDING', 'MATCHED', 'REVIEW_REQUIRED'] },
  itemId: { type: Schema.Types.ObjectId, ref: 'ItemMaster' },
  packingOptionId: { type: Schema.Types.ObjectId, ref: 'ItemPackingOption' },
  revision: Number,
  packingItemId: { type: Schema.Types.ObjectId, ref: 'ItemMaster' },
  choiceCode: Number,
  hmiPackingType: Number,
  baseOnly: Boolean,
}, { _id: false });

const ProductionBlanketRollSchema = new Schema(
  {
    companyId: { type: Schema.Types.ObjectId, ref: "Company", required: true, index: true },
    campaign: { type: Schema.Types.ObjectId, ref: "Campaign", required: true, index: true },
    gatewayId: { type: String, required: true, index: true },

    recordId: { type: String, required: true },
    at: { type: Date, required: true, index: true },

    // Raw fields from PLC
    productCode: { type: Number, required: true },
    temperatureValue: { type: Number, required: true },
    densityValue: { type: Number, required: true },
    sizeCode: {
      type: Number,
      required() { return (this.productCode === 1 || this.productCode === 4) && this.dimensions == null; },
    },
    dimensions: { type: GatewayDimensionsSchema },
    packingTypeCode: plcInt,
    packingChoiceCode: plcInt,
    unitsPerPack: plcInt,
    packingSelection: { type: PackingSelectionSchema },
    packingGroupId: { type: String, maxlength: 80, immutable: true },
    packingMemberNo: { type: Number, min: 1, max: 32767, validate: Number.isInteger, immutable: true },
    packingGroupStatus: { type: String, enum: ['READY', 'CLOSED', 'REVIEW_REQUIRED'] },
    packingGroupError: String,
    packingGroupNextAttemptAt: Date,
    packingGroupTransactionId: { type: Schema.Types.ObjectId, ref: 'InventoryTransaction' },

    batchNo: { type: String, default: "" },

    scaleNo: { type: Number, required: true },
    weightKg: { type: Number, required: true },

    // Captured at ingestion. Older code 4 records represent finished Modules.
    moduleStripCount: { type: Number, min: 1, validate: Number.isInteger },

    // normalized bool
    statusOk: { type: Boolean, required: true, index: true },

    // Final Item Master and inventory linkage.
    inventoryPosted: { type: Boolean, default: false, index: true },
    inventoryStatus: {
      type: String,
      enum: ["PENDING_MAPPING", "POSTED", "FAILED", "NOT_APPLICABLE"],
      default: "PENDING_MAPPING",
      index: true,
    },
    inventoryLastError: { type: String, default: null },
    inventoryLastAttemptAt: { type: Date, default: null, index: true },
    bomAlertPending: Boolean,
    packingChoiceAlertPending: Boolean,
    basePackingNeedsReview: Boolean,
    itemId: {
      type: Schema.Types.ObjectId,
      ref: "ItemMaster",
      default: null,
      index: true,
    },
    inventoryTransactionId: {
      type: Schema.Types.ObjectId,
      ref: "InventoryTransaction",
      default: null,
    },
    inventorySerialId: {
      type: Schema.Types.ObjectId,
      ref: "InventorySerial",
      default: null,
      index: true,
    },
    inventorySerialNo: { type: String, default: null, index: true },

    // Manual recovery never creates stock directly. It records who requested a
    // replay of the normal gateway posting path and, when an old Campaign was
    // deleted, which running Campaign was explicitly selected as its repair.
    inventoryRecovery: {
      attempts: { type: Number, default: 0 },
      failureCode: { type: String, default: null },
      nextAttemptAt: { type: Date, default: null },
      leaseUntil: { type: Date, default: null },
      leaseToken: { type: String, default: null },
      reviewRequired: { type: Boolean, default: false },
      alertPendingAt: { type: Date, default: null },
      lastReplayAt: { type: Date, default: null },
      lastReplayBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
      campaignReassignedAt: { type: Date, default: null },
      campaignReassignedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
      campaignReassignedFrom: { type: Schema.Types.ObjectId, ref: "Campaign", default: null },
      campaignReassignedTo: { type: Schema.Types.ObjectId, ref: "Campaign", default: null },
    },

    ingestBatchId: { type: Schema.Types.ObjectId, ref: "GatewayIngestBatch" },
  },
  { timestamps: true }
);

// Idempotency key: recordId + scaleNo is unique per gateway
ProductionBlanketRollSchema.index(
  { companyId: 1, gatewayId: 1, recordId: 1, scaleNo: 1 },
  { unique: true }
);
ProductionBlanketRollSchema.index({
  inventoryPosted: 1,
  inventoryStatus: 1,
  inventoryLastAttemptAt: 1,
  at: -1,
});
ProductionBlanketRollSchema.index({
  'inventoryRecovery.alertPendingAt': 1,
}, { sparse: true, name: 'gateway_recovery_pending_alert' });
ProductionBlanketRollSchema.index({ bomAlertPending: 1, _id: 1 }, {
  partialFilterExpression: { bomAlertPending: true }, name: 'gateway_pending_bom_alert',
});
ProductionBlanketRollSchema.index({ packingChoiceAlertPending: 1, _id: 1 }, {
  partialFilterExpression: { packingChoiceAlertPending: true }, name: 'gateway_pending_packing_choice_alert',
});
ProductionBlanketRollSchema.index({ companyId: 1, gatewayId: 1, scaleNo: 1, packingGroupId: 1, packingMemberNo: 1 }, {
  partialFilterExpression: { packingGroupId: { $type: 'string' } }, name: 'gateway_packing_group_members',
});
ProductionBlanketRollSchema.index({ packingGroupNextAttemptAt: 1, _id: 1 }, {
  partialFilterExpression: { packingGroupNextAttemptAt: { $exists: true } }, name: 'gateway_due_packing_groups',
});
ProductionBlanketRollSchema.index({
  companyId: 1,
  campaign: 1,
  at: -1,
  statusOk: 1,
  itemId: 1,
});
ProductionBlanketRollSchema.index({ companyId: 1, campaign: 1, at: 1, _id: 1 }, {
  name: 'company_campaign_shift_roll_order',
});

export default mongoose.model("ProductionBlanketRoll", ProductionBlanketRollSchema);
