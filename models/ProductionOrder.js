import mongoose from 'mongoose';

const { Schema } = mongoose;
export const activeProductionOrderStatuses = ['DRAFT', 'RELEASED', 'IN_PROGRESS'];

const materialSnapshotSchema = new Schema({
  itemId: { type: Schema.Types.ObjectId, ref: 'ItemMaster', required: true },
  plannedQuantity: { type: Number, required: true, min: 0 },
  issuedQuantity: { type: Number, min: 0, default: 0 },
  uom: { type: String, required: true, trim: true, lowercase: true },
  stage: { type: String, enum: ['RELEASE', 'PACKING'], default: 'RELEASE' },
}, { _id: false });

const operationSnapshotSchema = new Schema({
  code: { type: String, required: true, trim: true, uppercase: true },
  name: { type: String, required: true, trim: true },
  sequence: { type: Number, required: true },
  inventoryProcessStatus: { type: String, trim: true, uppercase: true, default: null },
  status: {
    type: String,
    enum: ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'SKIPPED'],
    default: 'PENDING',
  },
  startedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
  completedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
}, { _id: false });

const productionOrderSchema = new Schema({
  companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
  orderNo: { type: String, required: true, trim: true, uppercase: true },
  outputItemId: { type: Schema.Types.ObjectId, ref: 'ItemMaster', required: true, index: true },
  recipeId: { type: Schema.Types.ObjectId, ref: 'ManufacturingRecipe' },
  recipeRevision: Number,
  priority: { type: Number, enum: [1, 2, 3], default: 2 },
  plannedQuantity: { type: Number, required: true, min: 0.000001 },
  outputUom: { type: String, required: true, trim: true, lowercase: true },
  sourceWarehouseId: { type: Schema.Types.ObjectId, ref: 'Warehouse', required: true },
  outputWarehouseId: { type: Schema.Types.ObjectId, ref: 'Warehouse', required: true },
  sourceSalesOrderId: { type: Schema.Types.ObjectId, ref: 'SalesOrder', immutable: true },
  sourceSalesOrderLineIndex: { type: Number, min: 0, max: 29, validate: Number.isInteger, immutable: true },
  sourceSalesOrderNumber: { type: String, immutable: true },
  sourceSalesPlanKey: { type: String, immutable: true, select: false },
  status: {
    type: String,
    enum: ['DRAFT', 'RELEASED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'],
    default: 'DRAFT',
    index: true,
  },
  materials: { type: [materialSnapshotSchema], default: [] },
  operations: { type: [operationSnapshotSchema], default: [] },
  materialIssueTransactionId: {
    type: Schema.Types.ObjectId,
    ref: 'InventoryTransaction',
    default: null,
  },
  materialValue: { type: Number, min: 0, default: 0 },
  actualOutputQuantity: { type: Number, min: 0, default: 0 },
  packedQuantity: { type: Number, min: 0, default: 0 },
  rejectedQuantity: { type: Number, min: 0, default: 0 },
  outputLotIds: [{ type: Schema.Types.ObjectId, ref: 'InventoryLot' }],
  startedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
  notes: { type: String, trim: true, maxlength: 2000, default: '' },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true, optimisticConcurrency: true });

productionOrderSchema.index(
  { companyId: 1, orderNo: 1 },
  { unique: true, name: 'uniq_company_production_order_no' },
);
productionOrderSchema.index({ companyId: 1, status: 1, createdAt: -1 });
productionOrderSchema.index({ companyId: 1, outputItemId: 1, createdAt: -1 });
productionOrderSchema.index({ companyId: 1, sourceSalesOrderId: 1, sourceSalesOrderLineIndex: 1 }, {
  unique: true,
  name: 'uniq_company_active_production_sales_line',
  partialFilterExpression: { sourceSalesOrderId: { $type: 'objectId' }, status: { $in: activeProductionOrderStatuses } },
});
productionOrderSchema.index({ companyId: 1, sourceSalesPlanKey: 1 }, {
  unique: true,
  name: 'uniq_company_production_sales_plan_key',
  partialFilterExpression: { sourceSalesPlanKey: { $type: 'string' } },
});

export default mongoose.models.ProductionOrder
  || mongoose.model('ProductionOrder', productionOrderSchema, 'productionorders');
