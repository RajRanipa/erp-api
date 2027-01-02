import crypto from 'crypto';
import mongoose from 'mongoose';
import CampaignOperationEntry from '../models/CampaignOperationEntry.js';
import ChoppingBatch from '../models/ChoppingBatch.js';
import InventoryLot from '../models/InventoryLot.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import ManufacturingRecipe, { effectiveRecipeFilter } from '../models/ManufacturingRecipe.js';
import ProductionOrder, { activeProductionOrderStatuses } from '../models/ProductionOrder.js';
import SalesOrder from '../models/SalesOrder.js';
import Warehouse from '../models/Warehouse.js';
import {
  postConversion,
  postConversionInSession,
  postMaterialIssueInSession,
  postReceiptInSession,
  runTransaction,
} from './inventoryService.js';
import { AppError } from '../utils/errorHandler.js';
import { validOrderQuantity, validateOrderLineQuantities } from './dispatchService.js';
import { assessSalesFulfillment } from './salesFulfillmentService.js';
import { awaitingDispatchFilter, salesLineProgress } from './salesDispatchProgress.js';
import { reserveSalesStock } from './salesStockReservationService.js';
import { approvedPackingKey } from './itemPackingOptionService.js';
import { queueBoardWorkAlert } from './boardNotifications.js';

const fail = (message, statusCode = 400, code = 'MANUFACTURING_ERROR', details = null) =>
  new AppError(message, { statusCode, code, details });
const normalizeCode = value => String(value ?? '').trim().toUpperCase();
const positive = (value, field) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw fail(`${field} must be greater than zero`, 400, 'INVALID_QUANTITY', { field });
  }
  return Number(number.toFixed(6));
};
const makeOrderNo = () => {
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  return `MO-${date}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
};
const populatedOrder = query => query
  .populate({ path: 'outputItemId', select: 'sku name baseUom familyId attributes', populate: { path: 'familyId', select: 'code' } })
  .populate('recipeId', 'revision status')
  .populate('materials.itemId', 'sku name baseUom')
  .populate('sourceWarehouseId', 'code name')
  .populate('outputWarehouseId', 'code name')
  .populate('outputLotIds', 'lotNo processStatus qualityStatus onHandQuantity');
const bomItemFields = 'sku name baseUom familyId attributes';
const newestRevision = { revision: -1, _id: -1 };
const withBomComponents = query => query.populate('components.itemId', bomItemFields);


const outputItemFilter = (companyId, itemId, status) => ({
  _id: itemId,
  companyId,
  status,
  'capabilities.manufacturable': true,
});

async function activeOutputItem(companyId, itemId, session = null) {
  const item = await ItemMaster.findOne(outputItemFilter(companyId, itemId, 'active'))
    .populate({ path: 'familyId', select: 'code name', match: { companyId } }).session(session).lean();
  if (!item) throw fail('Active manufacturable output Item was not found', 404, 'OUTPUT_ITEM_NOT_FOUND');
  return item;
}

async function withBomWrite(companyId, itemId, write) {
  return ManufacturingRecipe.db.transaction(async session => {
    // Serialize changes for an Item even when it has no BOM revisions yet.
    const output = await ItemMaster.findOneAndUpdate(
      outputItemFilter(companyId, itemId, { $in: ['approved', 'active', 'blocked'] }),
      { $inc: { bomWriteVersion: 1 } },
      { new: true, session, timestamps: false },
    ).populate('familyId', 'code name').lean();
    if (!output) {
      throw fail('Select an approved, active or blocked manufacturable output item to set up its BOM', 404, 'OUTPUT_ITEM_NOT_FOUND');
    }
    return write(output, session);
  });
}

async function validateBlanketPlasticPacking(
  companyId,
  output,
  componentItems,
  recipeComponents,
  basisQuantity,
  session,
) {
  if (output.familyId?.code !== 'BLANKET') return;
  const plasticBagFamily = await ItemFamily.findOne({
    companyId,
    code: 'PLASTIC_BAG',
    status: 'active',
  }).select('_id').session(session).lean();
  if (!plasticBagFamily) {
    throw fail(
      'Create an active PLASTIC_BAG Item Family before configuring a Blanket BOM',
      409,
      'PLASTIC_BAG_FAMILY_REQUIRED',
    );
  }
  const itemById = new Map(componentItems.map(item => [String(item._id), item]));
  const plasticLines = recipeComponents.filter(component =>
    normalizeCode(component.stage) === 'PACKING'
    && String(itemById.get(String(component.itemId))?.familyId) === String(plasticBagFamily._id));
  const plasticPerRoll = plasticLines.reduce((total, component) => total + Number(component.quantity) / basisQuantity, 0);
  if (new Set(plasticLines.map(component => String(component.itemId))).size !== 1
    || plasticLines.some(component => itemById.get(String(component.itemId))?.baseUom !== 'nos')
    || Math.abs(plasticPerRoll - 1) > 1e-9) {
    throw fail(
      'Select one PLASTIC_BAG SKU in nos at PACKING and allow exactly one bag per Blanket roll',
      409,
      'BLANKET_PLASTIC_BAG_REQUIRED',
      { configuredPerRoll: Number(plasticPerRoll.toFixed(6)) },
    );
  }
}

async function validateBomComponents(companyId, output, input, basisQuantity, session) {
  if (!Array.isArray(input.components) || !input.components.length) {
    throw fail('A BOM requires at least one material component', 400, 'RECIPE_COMPONENT_REQUIRED');
  }
  const componentIds = input.components.map(component => component?.itemId);
  if (componentIds.some(itemId => !mongoose.isObjectIdOrHexString(itemId))) {
    throw fail('Select an Item for every BOM component', 400, 'INVALID_RECIPE_COMPONENT');
  }
  const components = await ItemMaster.find({
    _id: { $in: componentIds },
    companyId,
    status: 'active',
    'capabilities.consumable': true,
  }).session(session).lean();
  if (components.length !== new Set(componentIds.map(String)).size) {
    throw fail('Every component must be an active consumable Item', 409, 'INVALID_RECIPE_COMPONENT');
  }
  const componentById = new Map(components.map(item => [String(item._id), item]));
  const preparedComponents = input.components.map(component => ({
    itemId: component.itemId,
    uom: componentById.get(String(component.itemId)).baseUom,
    quantity: positive(component.quantity, 'component.quantity'),
    scrapPercent: Number(component.scrapPercent ?? 0),
    issueMethod: normalizeCode(component.issueMethod || 'FIFO'),
    stage: normalizeCode(component.stage || 'RELEASE'),
  }));
  await validateBlanketPlasticPacking(
    companyId,
    output,
    components,
    preparedComponents,
    basisQuantity,
    session,
  );
  if (output.familyId?.code === 'BOARD') {
    const packingFamilyIds = preparedComponents
      .filter(component => component.stage === 'PACKING')
      .map(component => componentById.get(String(component.itemId)).familyId);
    const packingFamilies = await ItemFamily.find({
      companyId,
      _id: { $in: packingFamilyIds },
      code: { $in: ['PLASTIC_BAG', 'BOX'] },
    }).select('_id code').session(session).lean();
    if (packingFamilies.length !== 2) {
      throw fail(
        'Add both a plastic bag and a corrugated box to the Board BOM and set both to Packing.',
        409,
        'BOARD_PACKING_MATERIAL_REQUIRED',
      );
    }
    const requiredFamilies = new Set(packingFamilies.map(family => String(family._id)));
    if (preparedComponents.some(line => line.stage === 'PACKING'
      && requiredFamilies.has(String(componentById.get(String(line.itemId)).familyId))
      && (!Number.isSafeInteger(line.quantity) || line.uom !== 'nos'))) {
      throw fail('Enter whole plastic bag and box quantities in nos per Board pack.', 409, 'BOARD_PACKING_UNIT_REQUIRED');
    }
  }
  return preparedComponents;
}

async function bomDraftFields(companyId, output, input, session, previous) {
  const basisQuantity = positive(input.basisQuantity ?? previous?.basisQuantity ?? 1, 'basisQuantity');
  const components = await validateBomComponents(companyId, output, {
    components: input.components ?? previous?.components,
  }, basisQuantity, session);
  return {
    basisQuantity,
    outputUom: previous?.outputUom ?? output.baseUom,
    expectedYieldPercent: Number(input.expectedYieldPercent ?? previous?.expectedYieldPercent ?? 100),
    components: input.components !== undefined || !previous ? components : previous.components,
    byProducts: input.byProducts ?? previous?.byProducts ?? [],
    operations: input.operations === undefined && previous ? previous.operations
      : (input.operations || []).map((operation, index) => ({
        code: normalizeCode(operation.code),
        name: String(operation.name || '').trim(),
        sequence: Number(operation.sequence || index + 1),
        inventoryProcessStatus: normalizeCode(operation.inventoryProcessStatus),
        quantityCapture: Boolean(operation.quantityCapture),
        qualityGate: Boolean(operation.qualityGate),
      })),
    packingRule: { ...previous?.packingRule, ...input.packingRule },
    notes: String(input.notes ?? previous?.notes ?? '').trim(),
  };
}

async function hasLegacyBomCodeIndex() {
  try {
    const indexes = await ManufacturingRecipe.listIndexes();
    return indexes.some(index => index.name === 'uniq_company_recipe_revision' && index.unique);
  } catch (error) {
    if (error.code === 26) return false; // A fresh database has no BOM collection yet.
    throw error;
  }
}

export async function createRecipe(companyId, actorId, input = {}) {
  if (!mongoose.isObjectIdOrHexString(input.outputItemId)) {
    throw fail('Select an output Item for the BOM', 400, 'OUTPUT_ITEM_REQUIRED');
  }
  if (input.bomId != null && !mongoose.isObjectIdOrHexString(input.bomId)) {
    throw fail('Select an existing BOM to create a revision', 400, 'INVALID_BOM_ID');
  }
  const legacyCodeIndex = await hasLegacyBomCodeIndex();
  return withBomWrite(companyId, input.outputItemId, async (output, session) => {
    const itemRevisions = { companyId, outputItemId: output._id };
    const last = await ManufacturingRecipe.findOne(itemRevisions)
      .sort(newestRevision).select('revision').session(session).lean();
    if (last && !input.bomId) {
      throw fail('This Item already has a BOM. Open it to edit the draft or create a revision', 409, 'BOM_ALREADY_EXISTS');
    }
    let previousSettings;
    if (input.bomId) {
      const first = await ManufacturingRecipe.findOne(itemRevisions)
        .sort({ _id: 1 }).select('_id').session(session).lean();
      if (!first?._id.equals(input.bomId)) {
        throw fail('BOM was not found for this Item', 404, 'BOM_NOT_FOUND');
      }
      const draft = await ManufacturingRecipe.exists({ ...itemRevisions, status: 'DRAFT' }).session(session);
      if (draft) {
        throw fail('This Item already has a draft BOM revision', 409, 'BOM_DRAFT_EXISTS');
      }
      previousSettings = await ManufacturingRecipe.findOne({ ...itemRevisions, status: 'ACTIVE' })
        .select('byProducts operations packingRule notes').session(session).lean();
    }
    const fields = await bomDraftFields(companyId, output, input, session, previousSettings);
    const recipe = new ManufacturingRecipe({
      companyId,
      outputItemId: output._id,
      revision: Math.floor(last?.revision ?? 0) + 1,
      ...fields,
      createdBy: actorId,
      updatedBy: actorId,
    });
    if (legacyCodeIndex) recipe.code = String(recipe._id);
    await recipe.save({ session });
    return recipe._id;
  });
}

async function withCurrentBomDraft(companyId, recipeId, write) {
  const revision = await ManufacturingRecipe.findOne({ _id: recipeId, companyId })
    .select('outputItemId').lean();
  if (!revision) throw fail('BOM revision was not found', 404, 'RECIPE_NOT_FOUND');
  return withBomWrite(companyId, revision.outputItemId, async (output, session) => {
    const draft = await ManufacturingRecipe.findOne({
      companyId,
      outputItemId: output._id,
      status: 'DRAFT',
    }).sort(newestRevision).session(session);
    if (!draft?._id.equals(revision._id)) {
      throw fail('Only the current draft BOM revision can be changed', 409, 'RECIPE_NOT_DRAFT');
    }
    await write(draft, output, session);
    return draft._id;
  });
}

export async function updateRecipe(companyId, recipeId, actorId, input = {}) {
  return withCurrentBomDraft(companyId, recipeId, async (draft, output, session) => {
    if (input.outputItemId !== undefined && !output._id.equals(input.outputItemId)) {
      throw fail('The output Item of an existing BOM cannot be changed', 400, 'BOM_OUTPUT_ITEM_FIXED');
    }
    const fields = await bomDraftFields(companyId, output, input, session, draft.toObject());
    draft.set({ ...fields, updatedBy: actorId });
    await draft.save({ session });
  });
}

export async function activateRecipe(companyId, recipeId, actorId) {
  return withCurrentBomDraft(companyId, recipeId, async (draft, output, session) => {
    await validateBomComponents(companyId, output, draft, draft.basisQuantity, session);
    await ManufacturingRecipe.updateMany(
      {
        companyId,
        outputItemId: draft.outputItemId,
        status: { $in: ['ACTIVE', 'DRAFT'] },
        _id: { $ne: draft._id },
      },
      { $set: { status: 'OBSOLETE', updatedBy: actorId } },
      { session },
    );
    draft.status = 'ACTIVE';
    draft.updatedBy = actorId;
    await draft.save({ session });
  });
}

export async function deleteDraftRecipe(companyId, recipeId) {
  return withCurrentBomDraft(companyId, recipeId, async (draft, output, session) => {
    if (await ProductionOrder.exists({ companyId, recipeId: draft._id }).session(session)) {
      throw fail('A production order uses this BOM revision.', 409, 'BOM_REVISION_IN_USE');
    }
    await draft.deleteOne({ session });
  });
}

async function recipeFilter(companyId, query) {
  const filter = { companyId };
  if (query.status) filter.status = normalizeCode(query.status);
  if (query.outputItemId) filter.outputItemId = query.outputItemId;
  if (query.outputFamilyCode) {
    const family = await ItemFamily.findOne({ companyId, code: normalizeCode(query.outputFamilyCode) })
      .select('_id').lean();
    if (!family) return null;
    const outputs = {
      companyId,
      familyId: family._id,
      ...(query.outputItemId ? { _id: query.outputItemId } : {}),
      ...(filter.status === 'ACTIVE' ? { status: 'active', 'capabilities.manufacturable': true } : {}),
    };
    const outputIds = await ItemMaster.distinct('_id', outputs);
    if (!outputIds.length) return null;
    filter.outputItemId = { $in: outputIds };
  }
  return filter;
}

async function outputFamilies(companyId, items) {
  const familyIds = [...new Set(items.map(item => item?.familyId).filter(Boolean).map(String))];
  const families = familyIds.length
    ? await ItemFamily.find({ companyId, _id: { $in: familyIds } }).select('code name').lean()
    : [];
  return new Map(families.map(family => [String(family._id), family]));
}

export async function listRecipes(companyId, query = {}, { legacy = false, orderOptions = false } = {}) {
  const filter = await recipeFilter(companyId, query);
  if (!filter) return [];
  const recipesQuery = ManufacturingRecipe.find(filter).populate('outputItemId', bomItemFields)
    .sort({ updatedAt: -1 }).limit(200);
  if (orderOptions) {
    recipesQuery.select('outputItemId revision');
  } else {
    withBomComponents(recipesQuery);
    if (!legacy) recipesQuery.select('-code -name');
  }
  const recipes = await recipesQuery.lean();
  const families = await outputFamilies(companyId, recipes.map(row => row.outputItemId));
  return recipes.map(recipe => {
    const family = families.get(String(recipe.outputItemId?.familyId));
    return { ...recipe, outputFamilyCode: family?.code ?? null, outputFamilyName: family?.name ?? null };
  });
}

export function listOrderBomOptions(companyId, { outputFamilyCode, outputItemId } = {}) {
  if (typeof outputFamilyCode !== 'string' || !outputFamilyCode.trim()) {
    throw fail('Choose an output family for the production order.', 400, 'OUTPUT_FAMILY_REQUIRED');
  }
  if (outputItemId != null && !mongoose.isObjectIdOrHexString(outputItemId)) {
    throw fail('Select a valid output item for the production order.', 400, 'INVALID_OUTPUT_ITEM');
  }
  return listRecipes(companyId, { status: 'ACTIVE', outputFamilyCode, outputItemId }, { orderOptions: true });
}

export async function getRecipe(companyId, recipeId, { legacy = false } = {}) {
  const recipeQuery = withBomComponents(ManufacturingRecipe.findOne({ companyId, _id: recipeId }))
    .populate('outputItemId', bomItemFields);
  if (!legacy) recipeQuery.select('-code -name');
  const recipe = await recipeQuery.lean();
  if (!recipe) throw fail('BOM revision was not found', 404, 'RECIPE_NOT_FOUND');
  const families = await outputFamilies(companyId, [recipe.outputItemId]);
  const family = families.get(String(recipe.outputItemId?.familyId));
  return { ...recipe, outputFamilyCode: family?.code ?? null, outputFamilyName: family?.name ?? null };
}

export async function listBomGroups(companyId, query = {}) {
  if (query.status) return listRecipes(companyId, query);
  const filter = await recipeFilter(companyId, query);
  if (!filter) return [];
  const match = ManufacturingRecipe.find(filter).cast();
  const grouped = await ManufacturingRecipe.aggregate([
    { $match: match },
    { $sort: { outputItemId: 1, ...newestRevision } },
    {
      $group: {
        _id: '$outputItemId',
        firstRevisionId: { $min: '$_id' },
        updatedAt: { $max: '$updatedAt' },
        revisions: {
          $push: {
            _id: '$_id',
            revision: '$revision',
            status: '$status',
            createdAt: '$createdAt',
            updatedAt: '$updatedAt',
          },
        },
      },
    },
    { $sort: { updatedAt: -1, _id: 1 } },
  ]);
  const groups = grouped.map(row => ({
    ...row,
    active: row.revisions.find(revision => revision.status === 'ACTIVE'),
    draft: row.revisions.find(revision => revision.status === 'DRAFT'),
  }));
  const revisionIds = groups.flatMap(({ active, draft }) => [active?._id, draft?._id].filter(Boolean));
  const [revisions, items] = await Promise.all([
    withBomComponents(ManufacturingRecipe.find({ companyId, _id: { $in: revisionIds } }))
      .select('-code -name').lean(),
    ItemMaster.find({ companyId, _id: { $in: groups.map(row => row._id) } })
      .select(`${bomItemFields} status`).lean(),
  ]);
  const itemById = new Map(items.map(item => [String(item._id), item]));
  const revisionById = new Map(revisions.map(revision => [String(revision._id), revision]));
  const families = await outputFamilies(companyId, items);
  return groups.map(row => {
    const outputItemId = itemById.get(String(row._id)) ?? null;
    const family = families.get(String(outputItemId?.familyId));
    const outputFamilyCode = family?.code ?? null;
    const outputFamilyName = family?.name ?? null;
    const fullRevision = metadata => {
      const revision = revisionById.get(String(metadata?._id));
      return revision ? { ...revision, outputItemId, outputFamilyCode, outputFamilyName } : null;
    };
    return {
      _id: row.firstRevisionId,
      outputItemId,
      outputFamilyCode,
      outputFamilyName,
      active: fullRevision(row.active),
      draft: fullRevision(row.draft),
      revisions: row.revisions,
    };
  });
}

export async function createProductionOrder(companyId, actorId, input = {}) {
  const plannedQuantity = positive(input.plannedQuantity, 'plannedQuantity');
  const output = await activeOutputItem(companyId, input.outputItemId);
  if (output.familyId?.code === 'BOARD') {
    throw fail('Plan Board production from a confirmed sales order.', 409, 'BOARD_SALES_ORDER_REQUIRED');
  }
  const order = await saveProductionDraft(companyId, actorId, input, { output, plannedQuantity });
  return populatedOrder(ProductionOrder.findOne({ _id: order._id, companyId }));
}

async function saveProductionDraft(companyId, actorId, input, { output, plannedQuantity, salesSource, session = null }) {
  const recipe = (!salesSource || input.recipeId) && await ManufacturingRecipe.findOne({
    _id: input.recipeId,
    ...(salesSource ? effectiveRecipeFilter(companyId, output._id) : { companyId, outputItemId: output._id, status: 'ACTIVE' }),
  }).session(session).lean();
  if ((!salesSource || input.recipeId) && !recipe) throw fail('An active BOM was not found for this item', 404, 'ACTIVE_RECIPE_NOT_FOUND');
  const warehouseCount = await Warehouse.countDocuments({
    _id: { $in: [input.sourceWarehouseId, input.outputWarehouseId] },
    companyId,
    status: 'active',
  }).session(session);
  const expectedWarehouseCount = String(input.sourceWarehouseId) === String(input.outputWarehouseId)
    ? 1
    : 2;
  if (warehouseCount !== expectedWarehouseCount) {
    throw fail('Source and output Warehouses must be active', 409, 'INVALID_PRODUCTION_WAREHOUSE');
  }
  const scale = plannedQuantity / (recipe?.basisQuantity ?? 1);
  const [order] = await ProductionOrder.create([{
    companyId,
    orderNo: normalizeCode(input.orderNo) || makeOrderNo(),
    outputItemId: output._id,
    recipeId: recipe?._id,
    recipeRevision: recipe?.revision,
    priority: input.priority,
    plannedQuantity,
    outputUom: output.baseUom,
    sourceWarehouseId: input.sourceWarehouseId,
    outputWarehouseId: input.outputWarehouseId,
    ...salesSource,
    materials: (recipe?.components || []).filter(component => !salesSource || component.stage === 'PACKING').map(component => ({
      itemId: component.itemId,
      plannedQuantity: Number((
        component.quantity * scale * (1 + (component.scrapPercent ?? 0) / 100)
      ).toFixed(6)),
      uom: component.uom,
      stage: component.stage,
    })),
    operations: [...(recipe?.operations || [])]
      .sort((left, right) => left.sequence - right.sequence)
      .map(operation => ({
        code: operation.code,
        name: operation.name,
        sequence: operation.sequence,
        inventoryProcessStatus: operation.inventoryProcessStatus,
      })),
    notes: String(input.notes || '').trim(),
    createdBy: actorId,
    updatedBy: actorId,
  }], { session });
  return order;
}

// The write arbitrates changes with Sales Orders and dispatch. Planning and
// release never operate on a sales order that closed in a concurrent request.
async function lockOpenBoardSale(companyId, id, session, lineIndex) {
  const order = await SalesOrder.findOneAndUpdate({ companyId, _id: id, ...awaitingDispatchFilter },
    { $inc: { boardPlanningVersion: 1 } }, { new: true, session, timestamps: false })
    .select('number lines').lean();
  const line = order?.lines[lineIndex];
  return line && salesLineProgress(line).assignableQuantity > 0 ? order : null;
}

export async function updateBoardDraft(companyId, orderId, actorId, input, { cancel = false } = {}) {
  if (!mongoose.isObjectIdOrHexString(orderId)) throw fail('Invalid production order ID.');
  return runTransaction(async session => {
    const order = await ProductionOrder.findOne({ companyId, _id: orderId, status: 'DRAFT' }).session(session);
    if (!order) throw fail('Only a Board draft can be edited or cancelled.', 409, 'BOARD_PLAN_NOT_DRAFT');
    const output = await ItemMaster.findOne({ companyId, _id: order.outputItemId })
      .select('familyId').populate({ path: 'familyId', select: 'code', match: { companyId } }).session(session).lean();
    if (output?.familyId?.code !== 'BOARD') throw fail('Select a Board draft.', 400, 'NOT_A_BOARD_ORDER');
    if (cancel) {
      order.status = 'CANCELLED';
    } else {
      const quantity = boardCount(input.plannedQuantity, 'planned quantity');
      if (!validOrderQuantity(quantity) || ![1, 2, 3].includes(input.priority)) throw fail('Enter a valid quantity and priority.');
      if (order.sourceSalesOrderId && !await lockOpenBoardSale(companyId, order.sourceSalesOrderId, session, order.sourceSalesOrderLineIndex)) {
        throw fail('This sales line is no longer awaiting dispatch.', 409, 'BOARD_SALES_LINE_CLOSED');
      }
      const scale = quantity / order.plannedQuantity;
      for (const material of order.materials) material.plannedQuantity = Number((material.plannedQuantity * scale).toFixed(6));
      order.plannedQuantity = quantity;
      order.priority = input.priority;
    }
    order.updatedBy = actorId;
    await order.save({ session });
    return order;
  });
}

export async function listBoardSalesDemand(companyId, { cursor } = {}) {
  return listSalesProductionWork(companyId, { cursor, family: 'BOARD' });
}

export async function listSalesProductionWork(companyId, { cursor, family: familyCode = 'BOARD' } = {}) {
  const code = normalizeCode(familyCode);
  if (!/^[A-Z][A-Z0-9_]{1,39}$/.test(code)) throw fail('Choose a product family.');
  const isBoard = code === 'BOARD';
  const filter = { companyId, ...awaitingDispatchFilter };
  if (cursor != null) {
    const parts = typeof cursor === 'string' && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)_([a-f\d]{24})$/i.exec(cursor);
    const date = parts && new Date(parts[1]);
    if (!date || !Number.isFinite(date.getTime())) throw fail('Invalid Board sales cursor.', 400, 'INVALID_BOARD_SALES_CURSOR');
    filter.$and = [{ $or: [{ createdAt: { $lt: date } }, { createdAt: date, _id: { $lt: parts[2] } }] }];
  }
  const family = await ItemFamily.findOne({ companyId, code }).select('_id').lean();
  if (!family) return { orders: [], nextCursor: null };
  const items = await ItemMaster.find({ companyId, familyId: family._id }).select('status capabilities.manufacturable').lean();
  if (!items.length) return { orders: [], nextCursor: null };
  const itemById = new Map(items.map(item => [String(item._id), item]));
  const limit = 40;
  const itemIds = items.map(item => item._id);
  // Exclude orders with only other families left *before* limiting a page.
  const matches = await SalesOrder.find({ ...filter, 'lines.itemId': { $in: itemIds },
    $expr: { $anyElementTrue: [{ $map: { input: '$lines', as: 'line', in: { $and: [
      { $in: ['$$line.itemId', itemIds] },
      { $gt: ['$$line.quantity', { $add: [{ $ifNull: ['$$line.assignedQuantity', 0] },
        { $ifNull: ['$$line.dispatchedQuantity', 0] }] }] },
    ] } } }] },
  })
    .select('number createdAt requestedDispatchDate lines hasAssignableQuantity dispatchOrderId').sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean();
  const page = matches.slice(0, limit);
  if (!page.length) return { orders: [], nextCursor: null };
  const [assessments, plans] = await Promise.all([
    assessSalesFulfillment(companyId, page, null, { boardDemand: true }),
    ProductionOrder.find({ companyId, sourceSalesOrderId: { $in: page.map(row => row._id) } })
      .select('sourceSalesOrderId sourceSalesOrderLineIndex orderNo status priority plannedQuantity actualOutputQuantity packedQuantity outputLotIds')
      .populate({ path: 'outputLotIds', select: 'processStatus onHandQuantity', match: { companyId, status: 'OPEN' } })
      .sort({ createdAt: -1, _id: -1 }).lean(),
  ]);
  const planByLine = new Map();
  const activePlans = new Set();
  for (const { sourceSalesOrderId, sourceSalesOrderLineIndex, ...plan } of plans) {
    const key = `${sourceSalesOrderId}:${sourceSalesOrderLineIndex}`;
    const active = activeProductionOrderStatuses.includes(plan.status);
    if (!planByLine.has(key) || (active && !activePlans.has(key))) planByLine.set(key, plan);
    if (active) activePlans.add(key);
  }
  const last = page.at(-1);
  return {
    orders: page.map(({ _id, number, createdAt, requestedDispatchDate, lines }, index) => ({
      _id, number, createdAt, requestedDispatchDate,
      lines: lines.flatMap((line, lineIndex) => {
        const { itemId, name, sku, baseUom, attributes, packingLabel } = line;
        const { assignableQuantity: quantity } = salesLineProgress(line);
        const item = itemById.get(String(itemId));
        if (!item || quantity <= 0) return [];
        const work = assessments[index];
        const key = `${_id}:${lineIndex}`;
        const plan = planByLine.get(key);
        let productionOrder = null;
        if (plan) {
          const { outputLotIds, ...summary } = plan;
          const stageQuantities = {};
          for (const lot of outputLotIds || []) {
            if (!['DRAWN', 'DRYING', 'DRIED_AWAITING_QC', 'EDGED'].includes(lot.processStatus)) continue;
            stageQuantities[lot.processStatus] = (stageQuantities[lot.processStatus] || 0) + lot.onHandQuantity;
          }
          productionOrder = { ...summary, stageQuantities };
        }
        const suggestedQuantity = Math.min(quantity, work.lineQuantitiesToPlan[lineIndex]);
        return [{ lineIndex, itemId, name, sku, baseUom, attributes, quantity, packingLabel,
          fulfillmentStatus: work.lineStatuses[lineIndex], suggestedQuantity, productionOrder,
          canPlan: isBoard && !activePlans.has(key) && item.status === 'active' && item.capabilities?.manufacturable === true && suggestedQuantity > 0 }];
      }),
    })).filter(row => row.lines.length),
    nextCursor: matches.length > limit ? `${last.createdAt.toISOString()}_${last._id}` : null,
  };
}

export async function planBoardSalesLine(companyId, salesOrderId, actorId, input = {}) {
  const { lineIndex, recipeId, sourceWarehouseId, outputWarehouseId, plannedQuantity, idempotencyKey, priority = 2 } = input;
  if (![salesOrderId, sourceWarehouseId, outputWarehouseId].every(mongoose.isObjectIdOrHexString)
    || (recipeId != null && !mongoose.isObjectIdOrHexString(recipeId)) || ![1, 2, 3].includes(priority)
    || !Number.isInteger(lineIndex) || lineIndex < 0 || lineIndex > 29) {
    throw fail('Choose a valid sales line, warehouses and priority.', 400, 'INVALID_BOARD_SALES_PLAN');
  }
  if (!validOrderQuantity(plannedQuantity)) throw fail('Enter a positive planned quantity.', 400, 'INVALID_QUANTITY');
  if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(idempotencyKey)) {
    throw fail('The Board planning request needs a valid idempotency key.', 400, 'INVALID_IDEMPOTENCY_KEY');
  }
  const replayFilter = { companyId, sourceSalesPlanKey: idempotencyKey };
  const lineFilter = { companyId, sourceSalesOrderId: salesOrderId, sourceSalesOrderLineIndex: lineIndex };
  const matchPlan = previous => {
    const matches = [salesOrderId, recipeId, sourceWarehouseId, outputWarehouseId].every((id, index) =>
      String(id).toLowerCase() === String([previous.sourceSalesOrderId, previous.recipeId, previous.sourceWarehouseId, previous.outputWarehouseId][index]));
    if (!matches || previous.sourceSalesOrderLineIndex !== lineIndex || previous.plannedQuantity !== plannedQuantity
      || (previous.priority ?? 2) !== priority) {
      throw fail('This request key is already attached to a different Board production plan.', 409, 'BOARD_PLAN_KEY_CONFLICT');
    }
    return { orderId: previous._id, duplicate: true };
  };
  let result;
  try {
    result = await runTransaction(async session => {
      const previous = await ProductionOrder.findOne(replayFilter).session(session).lean();
      if (previous) return matchPlan(previous);
      const order = await lockOpenBoardSale(companyId, salesOrderId, session, lineIndex);
      const line = order?.lines[lineIndex];
      if (!line) throw fail('This sales line is not awaiting dispatch.', 409, 'BOARD_SALES_LINE_CLOSED');
      if (await ProductionOrder.exists({ ...lineFilter, status: { $in: activeProductionOrderStatuses } }).session(session)) {
        throw fail('This sales line already has an open production plan.', 409, 'BOARD_ALREADY_PLANNED');
      }
      const output = await activeOutputItem(companyId, line.itemId, session);
      if (output.familyId?.code !== 'BOARD') throw fail('Select a Board sales line.', 400, 'NOT_A_BOARD_SALES_LINE');
      validateOrderLineQuantities([{ ...line, quantity: plannedQuantity }]);
      const planned = await saveProductionDraft(companyId, actorId, { recipeId, sourceWarehouseId, outputWarehouseId, priority }, {
        output, plannedQuantity, session,
        salesSource: { sourceSalesOrderId: order._id, sourceSalesOrderLineIndex: lineIndex,
          sourceSalesOrderNumber: order.number, sourceSalesPlanKey: idempotencyKey },
      });
      await queueBoardWorkAlert(companyId, 'release', planned._id, planned.orderNo, planned.plannedQuantity, session);
      await queueBoardWorkAlert(companyId, 'drawing_planned', planned._id, planned.orderNo, planned.plannedQuantity, session,
        `Priority: ${{ 1: 'First', 2: 'Normal', 3: 'Later' }[priority]}. Check the drawing queue for release status.`);
      return { orderId: planned._id, duplicate: false };
    });
  } catch (error) {
    if (error?.code !== 11000 || !error.keyPattern?.sourceSalesPlanKey) throw error;
    const previous = await ProductionOrder.findOne(replayFilter).lean();
    if (!previous) throw error;
    result = matchPlan(previous);
  }
  return { order: await getProductionOrder(companyId, result.orderId), duplicate: result.duplicate };
}

function directStripReceipts(companyId, orderId) {
  return CampaignOperationEntry.find({
    companyId, productionOrderId: orderId, type: 'OUTPUT', outputType: 'MODULE_STRIP',
    stripDisposition: 'DIRECT_WIP', active: true, outputInventoryLotId: { $exists: true },
  }).select('itemId name sku quantity weightKg reference outputInventoryLotId').sort({ at: 1, _id: 1 });
}

async function releaseMaterialLines(companyId, order, materials, lotSelections, session) {
  const receipts = await directStripReceipts(companyId, order._id).session(session).lean();
  const planned = new Map();
  for (const material of materials) {
    const itemId = String(material.itemId);
    planned.set(itemId, (planned.get(itemId) || 0) + material.plannedQuantity);
  }
  const reserved = new Map();
  const lots = receipts.length ? await InventoryLot.find({
    _id: { $in: receipts.map(receipt => receipt.outputInventoryLotId) },
    companyId, warehouseId: order.sourceWarehouseId, status: 'OPEN', qualityStatus: 'HOLD', processStatus: 'AVAILABLE',
  }).select('itemId lotNo bin onHandQuantity').session(session).lean() : [];
  const lotById = new Map(lots.map(lot => [String(lot._id), lot]));
  const lines = receipts.map(receipt => {
    const lot = lotById.get(String(receipt.outputInventoryLotId));
    const itemId = String(receipt.itemId);
    const quantity = (reserved.get(itemId) || 0) + receipt.quantity;
    if (!lot || String(lot.itemId) !== itemId || lot.onHandQuantity !== receipt.quantity
      || !planned.has(itemId) || quantity > planned.get(itemId)) {
      throw fail('The Module Strip WIP assigned to this order no longer matches its BOM or stock.', 409, 'MODULE_STRIP_WIP_MISMATCH');
    }
    reserved.set(itemId, quantity);
    return {
      itemId: receipt.itemId, warehouseId: order.sourceWarehouseId, quantity: receipt.quantity,
      qualityStatus: 'HOLD', processStatus: 'AVAILABLE', lotNo: lot.lotNo, bin: lot.bin,
    };
  });
  for (const material of materials) {
    const itemId = String(material.itemId);
    const fromWip = Math.min(reserved.get(itemId) || 0, material.plannedQuantity);
    reserved.set(itemId, (reserved.get(itemId) || 0) - fromWip);
    const quantity = Number((material.plannedQuantity - fromWip).toFixed(6));
    if (!quantity) continue;
    const selection = lotSelections?.[itemId] || {};
    lines.push({
      itemId: material.itemId, warehouseId: order.sourceWarehouseId, quantity,
      lotNo: selection.lotNo, bin: selection.bin,
      ...(selection.packingKey !== undefined ? { packingKey: selection.packingKey } : {}),
    });
  }
  return lines;
}

export async function releaseProductionOrder(companyId, orderId, actorId, input = {}) {
  await runTransaction(async session => {
    const order = await ProductionOrder.findOne({ _id: orderId, companyId }).session(session);
    if (!order) throw fail('Production Order was not found', 404, 'PRODUCTION_ORDER_NOT_FOUND');
    if (['RELEASED', 'IN_PROGRESS'].includes(order.status)) return;
    if (order.status !== 'DRAFT') throw fail('Only a Draft Production Order can be released', 409, 'ORDER_NOT_DRAFT');
    if (order.sourceSalesOrderId && !await lockOpenBoardSale(companyId, order.sourceSalesOrderId, session, order.sourceSalesOrderLineIndex)) {
      throw fail('This sales order is no longer awaiting dispatch. Its Board draft cannot be released.',
        409, 'BOARD_SALES_LINE_CLOSED');
    }

    const output = await ItemMaster.findOne({ _id: order.outputItemId, companyId })
      .select('familyId').populate('familyId', 'code').session(session).lean();
    if (output?.familyId?.code !== 'BOARD') {
      const materials = order.materials.filter(material => material.stage === 'RELEASE');
      const lines = await releaseMaterialLines(companyId, order, materials, input.lotSelections, session);
      const result = await postMaterialIssueInSession(companyId, actorId, {
        idempotencyKey: `mo-release:${order._id}`,
        referenceType: 'PRODUCTION_ORDER',
        referenceId: String(order._id),
        note: `Materials issued when ${order.orderNo} was released`,
        lines,
      }, session);
      order.materialIssueTransactionId = result.transaction._id;
      order.materialValue = result.transaction.totalValueOut;
      for (const material of materials) material.issuedQuantity = material.plannedQuantity;
    }
    order.status = 'RELEASED';
    order.startedAt = new Date();
    order.updatedBy = actorId;
    await order.save({ session });
    if (output?.familyId?.code === 'BOARD') {
      for (const stage of ['mixing', 'drawing']) {
        await queueBoardWorkAlert(companyId, stage, order._id, order.orderNo, order.plannedQuantity, session);
      }
    }
  });
  return getProductionOrder(companyId, orderId);
}

const boardFail = (message, code = 'INVALID_BOARD_STEP') => fail(message, 409, code);
const boardTransitions = { DRAWN: 'DRYING', DRYING: 'DRIED_AWAITING_QC', DRIED_AWAITING_QC: 'EDGED' };

function boardCount(value, field) {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count <= 0) throw fail(`Enter a whole ${field} greater than zero.`, 400, 'INVALID_QUANTITY');
  return count;
}

async function boardAction(companyId, orderId, input, action, work) {
  if (input.idempotencyKey != null && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(input.idempotencyKey)) {
    throw fail('Invalid Board request key.', 400, 'INVALID_IDEMPOTENCY_KEY');
  }
  await runTransaction(async session => {
    const order = await ProductionOrder.findOne({ _id: orderId, companyId }).session(session);
    if (!order) throw fail('Production Order was not found', 404, 'PRODUCTION_ORDER_NOT_FOUND');
    const item = await ItemMaster.findOne({ companyId, _id: order.outputItemId })
      .select('familyId').populate('familyId', 'code').session(session).lean();
    if (item?.familyId?.code !== 'BOARD') throw boardFail('This workflow is only for Board orders.', 'NOT_A_BOARD_ORDER');
    const key = `board:${order._id}:${action}:${input.idempotencyKey ?? `${input.lotId ?? 'draw'}:${input.toProcessStatus ?? ''}`}`;
    if (await InventoryTransaction.exists({ companyId, idempotencyKey: key }).session(session)) return;
    if (!['RELEASED', 'IN_PROGRESS'].includes(order.status)) throw boardFail('Release the Board plan before recording work.');
    await work(order, key, session);
    const wip = await InventoryLot.exists({ companyId, _id: { $in: order.outputLotIds }, status: 'OPEN',
      processStatus: { $in: [...Object.keys(boardTransitions), 'EDGED'] } }).session(session);
    if (order.actualOutputQuantity >= order.plannedQuantity && !wip) {
      order.status = 'COMPLETED';
      order.completedAt = new Date();
    } else {
      order.status = 'IN_PROGRESS';
    }
    await order.save({ session });
  });
  return getProductionOrder(companyId, orderId);
}

async function loadBoardLot(companyId, order, lotId, session) {
  if (!mongoose.isObjectIdOrHexString(lotId) || !order.outputLotIds.some(id => String(id) === String(lotId))) {
    throw boardFail('Lot does not belong to this Board order.', 'ORDER_LOT_MISMATCH');
  }
  const lot = await InventoryLot.findOne({
    companyId, _id: lotId, itemId: order.outputItemId, status: 'OPEN', onHandQuantity: { $gt: 0 },
  }).session(session).lean();
  if (!lot) throw boardFail('This Board lot has no remaining quantity.');
  return lot;
}

const boardInput = (lot, quantity) => ({
  itemId: lot.itemId, warehouseId: lot.warehouseId, bin: lot.bin, lotNo: lot.lotNo,
  processStatus: lot.processStatus, qualityStatus: lot.qualityStatus, quantity,
});
const boardOutput = (lot, quantity, processStatus, qualityStatus, packing) => ({
  itemId: lot.itemId, warehouseId: lot.warehouseId, bin: lot.bin, quantity, processStatus, qualityStatus,
  lotNo: `${lot.lotNo.slice(0, 75)}-${crypto.randomBytes(5).toString('hex')}`, ...packing,
});

async function moveBoardQuantity(companyId, actorId, order, lot, key, referenceType, inputs, outputs, session) {
  const { transaction } = await postConversionInSession(companyId, actorId, {
    idempotencyKey: key, referenceType, referenceId: String(order._id), inputs, outputs,
  }, session);
  if (inputs[0].quantity === lot.onHandQuantity) {
    order.outputLotIds = order.outputLotIds.filter(id => String(id) !== String(lot._id));
  }
  const ids = transaction.entries.filter(entry => entry.direction === 'IN').map(entry => entry.lotId);
  order.outputLotIds.push(...ids);
  order.updatedBy = actorId;
  return ids;
}

export function drawBoard(companyId, orderId, actorId, input = {}) {
  return boardAction(companyId, orderId, input, 'draw', async (order, key, session) => {
    const quantity = boardCount(input.quantity, 'draw quantity');
    if (quantity + order.actualOutputQuantity > order.plannedQuantity) {
      throw boardFail('Draw quantity exceeds the balance on this plan.');
    }
    const { transaction } = await postReceiptInSession(companyId, actorId, {
      idempotencyKey: key, itemId: order.outputItemId, warehouseId: order.outputWarehouseId,
      quantity, unitCost: 0, lotNo: input.lotNo?.trim() || `${order.orderNo}-D${order.actualOutputQuantity + 1}`,
      qualityStatus: 'HOLD', processStatus: 'DRAWN', sourceType: 'PRODUCTION_ORDER',
      sourceId: String(order._id), referenceType: 'BOARD_DRAW', referenceId: String(order._id),
    }, session);
    order.outputLotIds.push(transaction.entries[0].lotId);
    order.actualOutputQuantity += quantity;
    order.updatedBy = actorId;
    await queueBoardWorkAlert(companyId, 'drying', transaction._id, order.orderNo, quantity, session);
  });
}

export function advanceBoardLot(companyId, orderId, actorId, input = {}) {
  return boardAction(companyId, orderId, input, 'advance', async (order, key, session) => {
    const lot = await loadBoardLot(companyId, order, input.lotId, session);
    const next = boardTransitions[lot.processStatus];
    if (!next || next !== normalizeCode(input.toProcessStatus) || lot.qualityStatus === 'REJECTED') {
      throw boardFail('Move the Boards through drawing, drying, then edging and sizing.');
    }
    const quantity = boardCount(input.quantity ?? lot.onHandQuantity, 'stage quantity');
    if (quantity > lot.onHandQuantity) throw boardFail('Quantity exceeds the balance in this lot.');
    const ids = await moveBoardQuantity(companyId, actorId, order, lot, key, `BOARD_${next}`,
      [boardInput(lot, quantity)], [boardOutput(lot, quantity, next, 'HOLD')], session);
    if (next === 'DRIED_AWAITING_QC' || next === 'EDGED') {
      await queueBoardWorkAlert(companyId, next === 'EDGED' ? 'packing' : 'edging', ids[0], order.orderNo, quantity, session);
    }
  });
}

export function inspectBoardLot(companyId, orderId, actorId, input = {}) {
  return boardAction(companyId, orderId, input, 'inspect', async (order, key, session) => {
    const lot = await loadBoardLot(companyId, order, input.lotId, session);
    if (!['DRIED_AWAITING_QC', 'EDGED'].includes(lot.processStatus) || lot.qualityStatus === 'REJECTED') {
      throw boardFail('Record rejects only after drying or edging and sizing.');
    }
    const rejected = Number(input.rejectedQuantity ?? 0);
    const accepted = Number(input.acceptedQuantity ?? 0);
    const quantity = boardCount(accepted + rejected, 'inspection quantity');
    if (![accepted, rejected].every(value => Number.isSafeInteger(value) && value >= 0) || quantity > lot.onHandQuantity) {
      throw boardFail('Accepted and rejected quantities must fit within this lot.');
    }
    const outputs = [];
    if (accepted > 0) outputs.push(boardOutput(lot, accepted, lot.processStatus, 'HOLD'));
    if (rejected > 0) outputs.push(boardOutput(lot, rejected, 'REJECTED', 'REJECTED'));
    const ids = await moveBoardQuantity(companyId, actorId, order, lot, key, 'BOARD_QC',
      [boardInput(lot, quantity)], outputs, session);
    order.rejectedQuantity += rejected;
    if (rejected) await queueBoardWorkAlert(companyId, 'rejects', ids[0], order.orderNo, rejected, session);
  });
}

export function packBoardLot(companyId, orderId, actorId, input = {}) {
  return boardAction(companyId, orderId, input, 'pack', async (order, key, session) => {
    const lot = await loadBoardLot(companyId, order, input.lotId, session);
    if (lot.processStatus !== 'EDGED' || lot.qualityStatus === 'REJECTED') {
      throw boardFail('Boards must be edged and sized before packing.', 'BOARD_LOT_NOT_READY_TO_PACK');
    }
    const quantity = boardCount(input.quantity ?? lot.onHandQuantity, 'packing quantity');
    if (quantity > lot.onHandQuantity) throw boardFail('Packing quantity exceeds the balance in this lot.');
    const recipe = order.recipeId
      ? await ManufacturingRecipe.findOne({ companyId, outputItemId: order.outputItemId, _id: order.recipeId }).session(session).lean()
      : await ManufacturingRecipe.findOne(effectiveRecipeFilter(companyId, order.outputItemId)).sort(newestRevision).session(session).lean();
    if (!recipe) throw boardFail('Activate a packing BOM for this Board before packing.', 'BOARD_PACKING_BOM_REQUIRED');
    const packingLines = await validateBomComponents(companyId, { _id: order.outputItemId, familyId: { code: 'BOARD' } },
      { components: recipe.components.filter(component => component.stage === 'PACKING') }, recipe.basisQuantity, session);
    const unitsPerPack = boardCount(recipe.basisQuantity, 'BOM output basis');
    if (Math.ceil(quantity / unitsPerPack) > 500) throw boardFail('Record at most 500 packs per submission.');
    const sale = order.sourceSalesOrderId && await SalesOrder.findOne({
      companyId, _id: order.sourceSalesOrderId, cancelledAt: null,
    }).session(session);
    const salesLine = sale?.lines[order.sourceSalesOrderLineIndex];
    if (salesLine?.packingOptionId && salesLine.unitsPerPack !== unitsPerPack) {
      throw boardFail('The Board packing BOM basis must match the selected sales pack size.', 'BOARD_PACKING_MISMATCH');
    }
    if (salesLine?.packingOptionId && salesLine.packingItemId
      && !packingLines.some(line => String(line.itemId) === String(salesLine.packingItemId))) {
      const extra = await ItemMaster.findOne({ companyId, _id: salesLine.packingItemId, status: 'active', baseUom: 'nos',
        'capabilities.consumable': true, 'capabilities.inventory': true }).select('_id').session(session).lean();
      if (!extra) throw boardFail('The additional packaging selected on the sales order is unavailable.', 'BOARD_PACKING_MISMATCH');
      packingLines.push({ itemId: extra._id, uom: 'nos', quantity: 1 });
    }
    const inputs = [boardInput(lot, quantity), ...packingLines.map(component => ({
      itemId: component.itemId, warehouseId: order.sourceWarehouseId,
      quantity: component.quantity * Math.ceil(quantity / unitsPerPack),
    }))];
    const outputs = [];
    for (let remaining = quantity; remaining > 0;) {
      const count = Math.min(remaining, unitsPerPack);
      outputs.push(boardOutput(lot, count, 'PACKED', 'AVAILABLE', {
        packingLabel: salesLine?.packingLabel || 'Plastic bag and box',
        packingKey: salesLine?.packingOptionId
          ? approvedPackingKey(salesLine.packingOptionId, salesLine.packingOptionRevision)
          : `BOARD-BOM-${recipe._id}`,
        packagingComponents: packingLines.map(component => ({
          itemId: component.itemId, uom: component.uom, quantity: Number((component.quantity / count).toFixed(6)),
        })),
      }));
      remaining -= count;
    }
    const ids = await moveBoardQuantity(companyId, actorId, order, lot, key, 'BOARD_PACKING', inputs, outputs, session);
    order.packedQuantity += quantity;
    if (!order.recipeId) {
      order.recipeId = recipe._id;
      order.recipeRevision = recipe.revision;
    }
    for (const material of order.materials.filter(row => row.stage === 'PACKING')) {
      material.issuedQuantity += inputs.slice(1).filter(row => String(row.itemId) === String(material.itemId))
        .reduce((total, row) => total + row.quantity, 0);
    }
    if (salesLine) {
      for (const lotId of ids) await reserveSalesStock(companyId, [salesLine], session, { lotId });
      await sale.save({ session });
    }
    await queueBoardWorkAlert(companyId, 'packed', ids[0], order.orderNo, quantity, session);
  });
}

const attributeValue = (item, code) =>
  item.attributes?.find(attribute => attribute.code === code)?.normalizedValue ?? null;

const choppingFields = 'batchNo sourceType grade outputWeightKg status createdAt createdBy reconciledAt reconciledBy inventoryTransactionId';

async function recordChoppedWeight(companyId, actorId, input) {
  const { sourceType, idempotencyKey } = input;
  const grade = typeof input.grade === 'number' || typeof input.grade === 'string' ? String(input.grade).trim() : '';
  if (!['NC_ROLL', 'ET'].includes(sourceType) || !['1260', '1425'].includes(grade)) {
    throw fail('Choose NC roll or ET and the classification temperature.', 400, 'INVALID_CHOPPING_SOURCE');
  }
  if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(idempotencyKey)) {
    throw fail('A valid chopping request key is required.', 400, 'INVALID_IDEMPOTENCY_KEY');
  }
  const outputWeightKg = positive(input.outputQuantity, 'outputQuantity');
  if (!['number', 'string'].includes(typeof input.outputQuantity) || outputWeightKg < 0.000001) {
    throw fail('Enter the measured weight after chopping in kg.', 400, 'INVALID_QUANTITY');
  }
  const identity = { companyId, idempotencyKey };
  let saved;
  try {
    // This is a floor measurement. Both stock movements wait until the input is known.
    const batch = await ChoppingBatch.create({ ...identity, sourceType, grade, outputWeightKg, createdBy: actorId,
      batchNo: `CHOP-${new mongoose.Types.ObjectId().toString().toUpperCase()}` });
    return { batch: { _id: batch._id, batchNo: batch.batchNo, sourceType, grade, outputWeightKg,
      status: batch.status, createdAt: batch.createdAt, createdBy: batch.createdBy }, duplicate: false };
  } catch (error) {
    if (error.code !== 11000) throw error;
    saved = await ChoppingBatch.findOne(identity).select(choppingFields).lean();
    if (!saved) throw error;
  }
  if (saved.sourceType !== sourceType || saved.grade !== grade || saved.outputWeightKg !== outputWeightKg) {
    throw fail('This request key was already used for a different chopping entry.', 409, 'CHOPPING_KEY_CONFLICT');
  }
  return { batch: saved, duplicate: true };
}

export async function listChoppingBatches(companyId, query = {}) {
  const status = query.status || 'PENDING_INPUT_RECONCILIATION';
  if (!['PENDING_INPUT_RECONCILIATION', 'POSTED'].includes(status)
    || (query.cursor && !mongoose.isObjectIdOrHexString(query.cursor))) {
    throw fail('Invalid chopping batch status or cursor.', 400, 'INVALID_CHOPPING_QUERY');
  }
  const limit = Number(query.limit ?? 50);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw fail('Choose a page size between 1 and 200.', 400, 'INVALID_CHOPPING_QUERY');
  }
  const rows = await ChoppingBatch.find({ companyId, status, ...(query.cursor ? { _id: { $lt: query.cursor } } : {}) })
    .select(choppingFields).sort({ _id: -1 }).limit(limit + 1).lean();
  const batches = rows.slice(0, limit);
  return { batches, nextCursor: rows.length > limit ? String(batches.at(-1)._id) : null };
}

export async function processChopping(companyId, actorId, input = {}) {
  if (input.sourceType !== undefined && input.inputs === undefined) {
    return recordChoppedWeight(companyId, actorId, input);
  }
  const batchNo = normalizeCode(input.batchNo);
  if (!batchNo) {
    throw fail('Chopping batch number is required', 400, 'CHOPPING_BATCH_NO_REQUIRED');
  }
  if (!Array.isArray(input.inputs) || !input.inputs.length) {
    throw fail('Chopping requires ET, rejected Blanket or Chopped Fibre inputs', 400, 'CHOPPING_INPUT_REQUIRED');
  }
  if (input.inputs.some(row => !mongoose.isObjectIdOrHexString(row?.itemId))) {
    throw fail('Choose a stock Item for every chopping input.', 400, 'INVALID_CHOPPING_INPUT');
  }
  const output = await ItemMaster.findOne({
    _id: input.outputItemId,
    companyId,
    status: 'active',
  }).populate('familyId', 'code').lean();
  if (!output || output.familyId?.code !== 'CHOPPED_FIBRE') {
    throw fail('Output must be an active Chopped Fibre Item', 409, 'INVALID_CHOPPED_OUTPUT');
  }
  const inputItems = await ItemMaster.find({
    _id: { $in: input.inputs.map(row => row.itemId) },
    companyId,
    status: 'active',
  }).populate('familyId', 'code').lean();
  const itemById = new Map(inputItems.map(item => [String(item._id), item]));
  const families = new Set(inputItems.map(item => item.familyId?.code));
  const secondChop = families.size === 1 && families.has('CHOPPED_FIBRE');
  if (!secondChop && [...families].some(code => !['ET', 'BLANKET'].includes(code))) {
    throw fail(
      'First chopping may only mix ET and rejected Blanket',
      409,
      'INVALID_CHOPPING_INPUT_FAMILY',
    );
  }
  const outputGrade = attributeValue(output, 'chopping_grade');
  if (secondChop && outputGrade !== 'double') {
    throw fail('Second chopping output must be Double Chopped', 409, 'INVALID_SECOND_CHOP_OUTPUT');
  }
  if (!secondChop && outputGrade !== 'normal') {
    throw fail('First chopping output must be Normal Chopped', 409, 'INVALID_FIRST_CHOP_OUTPUT');
  }
  const temperature = attributeValue(output, 'classification_temperature');
  for (const row of input.inputs) {
    const item = itemById.get(String(row.itemId));
    if (!item) throw fail('A chopping input Item was not found', 404, 'CHOPPING_ITEM_NOT_FOUND');
    if (row.serialNos != null && (!Array.isArray(row.serialNos)
      || (row.serialNos.length > 0 && item.familyId?.code !== 'BLANKET'))) {
      throw fail('Scanned roll serials require a rejected Blanket input.', 400, 'INVALID_NC_SERIAL_INPUT');
    }
    if (
      attributeValue(item, 'classification_temperature') !== temperature
    ) {
      throw fail(
        'Chopping inputs and output must share the same classification temperature',
        409,
        'CHOPPING_SEGREGATION_MISMATCH',
      );
    }
    if (item.familyId?.code === 'BLANKET' && normalizeCode(row.qualityStatus) !== 'REJECTED') {
      throw fail(
        'Only rejected Blanket may be consumed by chopping',
        409,
        'ACCEPTED_BLANKET_CHOP_NOT_ALLOWED',
      );
    }
    if (
      ['ET', 'CHOPPED_FIBRE'].includes(item.familyId?.code)
      && normalizeCode(row.qualityStatus || 'AVAILABLE') !== 'AVAILABLE'
    ) {
      throw fail(
        'Only available ET or Chopped Fibre may be consumed',
        409,
        'CHOPPING_INPUT_NOT_AVAILABLE',
      );
    }
    if (
      secondChop
      && attributeValue(item, 'chopping_grade') !== 'normal'
    ) {
      throw fail('Only Normal Chopped Fibre can be chopped a second time', 409, 'INVALID_SECOND_CHOP_INPUT');
    }
  }
  const conversion = {
    // The business document number is the idempotency boundary. Retrying the
    // same batch can never consume its stored inputs twice.
    idempotencyKey: `chopping-batch:${batchNo}`,
    referenceType: 'CHOPPING_BATCH',
    referenceId: batchNo,
    captureWeightYield: true,
    note: input.note || (secondChop ? 'Second chopping conversion' : 'ET / rejected Blanket chopping'),
    inputs: input.inputs.map(row => ({
      ...row,
      processStatus: row.processStatus
        || (itemById.get(String(row.itemId))?.familyId?.code === 'BLANKET'
          ? 'REJECTED'
          : 'AVAILABLE'),
    })),
    outputs: [{
      itemId: output._id,
      warehouseId: input.outputWarehouseId,
      bin: input.outputBin,
      quantity: positive(input.outputQuantity, 'outputQuantity'),
      lotNo: input.outputLotNo || batchNo,
      qualityStatus: 'AVAILABLE',
      processStatus: 'AVAILABLE',
      costAllocationWeight: 1,
    }],
  };
  const staged = await ChoppingBatch.findOne({ companyId, batchNo }).select('_id sourceType grade outputWeightKg').lean();
  if (input.reconcileBatchId != null && (!staged || String(staged._id) !== String(input.reconcileBatchId))) {
    throw fail('The recorded chopping batch could not be found.', 404, 'CHOPPING_BATCH_NOT_FOUND');
  }
  if (!staged) return postConversion(companyId, actorId, conversion, { chopping: true });
  const expectedFamily = staged.sourceType === 'NC_ROLL' ? 'BLANKET' : 'ET';
  const allowedStatuses = expectedFamily === 'BLANKET' ? ['REJECTED'] : ['AVAILABLE', 'PACKED'];
  const wrongInputUnit = inputItems.some(item => expectedFamily === 'BLANKET'
    ? !['roll', 'nos'].includes(item.baseUom) || item.catchUom !== 'kg' : item.baseUom !== 'kg');
  if (temperature !== staged.grade || families.size !== 1 || !families.has(expectedFamily)
    || conversion.outputs[0].quantity !== staged.outputWeightKg || output.baseUom !== 'kg' || wrongInputUnit
    || conversion.inputs.some(row => !normalizeCode(row.lotNo) || row.serialNos != null
      || !allowedStatuses.includes(normalizeCode(row.processStatus)))) {
    throw fail('Choose stock lots matching the recorded material and grade, and use the recorded output weight.',
      409, 'CHOPPING_RECONCILIATION_MISMATCH');
  }
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify({
    inputs: conversion.inputs.map(row => [String(row.itemId), String(row.warehouseId), normalizeCode(row.lotNo),
      row.bin ?? null, row.packingKey ?? null, normalizeCode(row.processStatus), positive(row.quantity, 'quantity')]),
    output: [String(output._id), String(input.outputWarehouseId), input.outputBin ?? null, normalizeCode(input.outputLotNo || batchNo)],
  })).digest('hex');
  return runTransaction(async session => {
    // Claim the batch before touching stock. Concurrent requests retry against the posted batch.
    const batch = await ChoppingBatch.findOneAndUpdate({ _id: staged._id, companyId, status: 'PENDING_INPUT_RECONCILIATION' },
      { $set: { status: 'POSTED', reconciledAt: new Date(), reconciledBy: actorId, reconciliationFingerprint: fingerprint } },
      { session, new: true });
    if (!batch) {
      const posted = await ChoppingBatch.findOne({ _id: staged._id, companyId, reconciliationFingerprint: fingerprint })
        .select(choppingFields).session(session).lean();
      if (!posted) throw fail('This chopping batch was reconciled with a different stock selection.',
        409, 'CHOPPING_RECONCILIATION_CONFLICT');
      const transaction = await InventoryTransaction.findOne({ _id: posted.inventoryTransactionId, companyId }).session(session).lean();
      return { batch: posted, transaction, duplicate: true };
    }
    const result = await postConversionInSession(companyId, actorId, conversion, session, { chopping: 'reconcile' });
    if (result.duplicate) throw fail('This batch reference already has a separate stock transaction.', 409, 'CHOPPING_REFERENCE_CONFLICT');
    batch.inventoryTransactionId = result.transaction._id;
    await batch.save({ session });
    return { batch, ...result };
  });
}

export async function listProductionOrders(companyId, query = {}, { excludeBoard = false } = {}) {
  const filter = { companyId };
  const boardStage = query.boardStage;
  const stageProcesses = {
    dry: ['DRAWN', 'DRYING'], edge: ['DRIED_AWAITING_QC'], pack: ['EDGED'],
  };
  if (boardStage !== undefined && (typeof boardStage !== 'string' || query.outputFamilyCode !== 'BOARD'
    || (boardStage !== 'draw' && !Object.hasOwn(stageProcesses, boardStage)))) {
    throw fail('Choose a valid Board production stage.', 400, 'INVALID_BOARD_STAGE');
  }
  if (query.status) filter.status = normalizeCode(query.status);
  if (query.outputItemId) filter.outputItemId = query.outputItemId;
  if (query.outputFamilyCode) {
    const family = await ItemFamily.findOne({ companyId, code: normalizeCode(query.outputFamilyCode) }).select('_id').lean();
    if (!family) return [];
    const matchingItems = await ItemMaster.distinct('_id', { companyId, familyId: family._id, ...(query.outputItemId ? { _id: query.outputItemId } : {}) });
    filter.outputItemId = { $in: matchingItems };
  } else if (excludeBoard) {
    const family = await ItemFamily.findOne({ companyId, code: 'BOARD' }).select('_id').lean();
    if (family) filter.outputItemId = { ...(filter.outputItemId ? { $eq: filter.outputItemId } : {}),
      $nin: await ItemMaster.distinct('_id', { companyId, familyId: family._id }) };
  }
  if (boardStage === 'draw') {
    filter.status = { $in: activeProductionOrderStatuses };
    filter.$expr = { $gt: ['$plannedQuantity', { $ifNull: ['$actualOutputQuantity', 0] }] };
  } else if (boardStage) {
    filter.status = { $in: ['RELEASED', 'IN_PROGRESS'] };
    filter.outputLotIds = { $in: await InventoryLot.distinct('_id', {
      companyId, itemId: filter.outputItemId, status: 'OPEN', onHandQuantity: { $gt: 0 },
      qualityStatus: { $ne: 'REJECTED' }, processStatus: { $in: stageProcesses[boardStage] },
    }) };
  }
  const rows = ProductionOrder.find(filter).sort({ priority: 1, createdAt: -1 }).limit(200);
  if (query.view === 'summary') {
    return rows.select('orderNo outputItemId plannedQuantity actualOutputQuantity outputUom status outputWarehouseId sourceSalesOrderNumber priority')
      .populate('outputItemId', 'sku name attributes')
      .populate('outputWarehouseId', 'code name')
      .lean();
  }
  return populatedOrder(rows).lean();
}

export async function getProductionOrder(companyId, orderId) {
  const order = await populatedOrder(ProductionOrder.findOne({ _id: orderId, companyId })).lean();
  if (!order) throw fail('Production Order was not found', 404, 'PRODUCTION_ORDER_NOT_FOUND');
  if (order.outputItemId?.familyId?.code === 'MODULE') {
    order.directStripLots = await directStripReceipts(companyId, order._id)
      .populate('outputInventoryLotId', 'lotNo onHandQuantity').lean();
  }
  return order;
}
