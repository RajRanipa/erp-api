import crypto from 'crypto';
import mongoose from 'mongoose';
import CampaignOperationEntry from '../models/CampaignOperationEntry.js';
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
  postMaterialIssueInSession,
  postReceipt,
  runTransaction,
  transitionLotProcess,
} from './inventoryService.js';
import { AppError } from '../utils/errorHandler.js';
import { validOrderQuantity, validateOrderLineQuantities } from './dispatchService.js';
import { assessSalesFulfillment } from './salesFulfillmentService.js';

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

const existingInventoryAction = (companyId, idempotencyKey) =>
  InventoryTransaction.findOne({ companyId, idempotencyKey }).lean();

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
    const packingFamilies = await ItemFamily.distinct('code', {
      companyId,
      _id: { $in: packingFamilyIds },
      code: { $in: ['PLASTIC_BAG', 'BOX'] },
    }).session(session);
    if (packingFamilies.length !== 2) {
      throw fail(
        'Add both a plastic bag and a corrugated box to the Board BOM and set both to Packing.',
        409,
        'BOARD_PACKING_MATERIAL_REQUIRED',
      );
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
  const recipe = await ManufacturingRecipe.findOne({
    _id: input.recipeId,
    ...(salesSource ? effectiveRecipeFilter(companyId, output._id) : { companyId, outputItemId: output._id, status: 'ACTIVE' }),
  }).session(session).lean();
  if (!recipe) throw fail('An active BOM was not found for this item', 404, 'ACTIVE_RECIPE_NOT_FOUND');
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
  const scale = plannedQuantity / recipe.basisQuantity;
  const [order] = await ProductionOrder.create([{
    companyId,
    orderNo: normalizeCode(input.orderNo) || makeOrderNo(),
    outputItemId: output._id,
    recipeId: recipe._id,
    recipeRevision: recipe.revision,
    plannedQuantity,
    outputUom: output.baseUom,
    sourceWarehouseId: input.sourceWarehouseId,
    outputWarehouseId: input.outputWarehouseId,
    ...salesSource,
    materials: recipe.components.map(component => ({
      itemId: component.itemId,
      plannedQuantity: Number((
        component.quantity * scale * (1 + (component.scrapPercent ?? 0) / 100)
      ).toFixed(6)),
      uom: component.uom,
      stage: component.stage,
    })),
    operations: [...(recipe.operations || [])]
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

const openSalesOrder = { cancelledAt: null, dispatchOrderId: null };

// The write arbitrates changes with Sales Orders and dispatch. Planning and
// release never operate on a sales order that closed in a concurrent request.
function lockOpenBoardSale(companyId, id, session) {
  return SalesOrder.findOneAndUpdate({ companyId, _id: id, ...openSalesOrder },
    { $inc: { boardPlanningVersion: 1 } }, { new: true, session, timestamps: false })
    .select('number lines').lean();
}

export async function listBoardSalesDemand(companyId, { cursor } = {}) {
  const filter = { companyId, ...openSalesOrder };
  if (cursor != null) {
    const parts = typeof cursor === 'string' && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)_([a-f\d]{24})$/i.exec(cursor);
    const date = parts && new Date(parts[1]);
    if (!date || !Number.isFinite(date.getTime())) throw fail('Invalid Board sales cursor.', 400, 'INVALID_BOARD_SALES_CURSOR');
    filter.$or = [{ createdAt: { $lt: date } }, { createdAt: date, _id: { $lt: parts[2] } }];
  }
  const family = await ItemFamily.findOne({ companyId, code: 'BOARD' }).select('_id').lean();
  if (!family) return { orders: [], nextCursor: null };
  const items = await ItemMaster.find({ companyId, familyId: family._id }).select('status capabilities.manufacturable').lean();
  if (!items.length) return { orders: [], nextCursor: null };
  const itemById = new Map(items.map(item => [String(item._id), item]));
  const limit = 40;
  const matches = await SalesOrder.find({ ...filter, 'lines.itemId': { $in: items.map(item => item._id) } })
    .select('number createdAt requestedDispatchDate lines').sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean();
  const page = matches.slice(0, limit);
  if (!page.length) return { orders: [], nextCursor: null };
  const [assessments, plans] = await Promise.all([
    assessSalesFulfillment(companyId, page, null, { boardDemand: true }),
    ProductionOrder.find({ companyId, sourceSalesOrderId: { $in: page.map(row => row._id) } })
      .select('sourceSalesOrderId sourceSalesOrderLineIndex orderNo status').sort({ createdAt: -1, _id: -1 }).lean(),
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
      lines: lines.flatMap(({ itemId, name, sku, baseUom, attributes, quantity, packingLabel }, lineIndex) => {
        const item = itemById.get(String(itemId));
        if (!item) return [];
        const work = assessments[index];
        const key = `${_id}:${lineIndex}`;
        const productionOrder = planByLine.get(key) || null;
        const suggestedQuantity = work.lineQuantitiesToPlan[lineIndex];
        return [{ lineIndex, itemId, name, sku, baseUom, attributes, quantity, packingLabel,
          fulfillmentStatus: work.lineStatuses[lineIndex], suggestedQuantity, productionOrder,
          canPlan: !activePlans.has(key) && item.status === 'active' && item.capabilities?.manufacturable === true && suggestedQuantity > 0 }];
      }),
    })),
    nextCursor: matches.length > limit ? `${last.createdAt.toISOString()}_${last._id}` : null,
  };
}

export async function planBoardSalesLine(companyId, salesOrderId, actorId, input = {}) {
  const { lineIndex, recipeId, sourceWarehouseId, outputWarehouseId, plannedQuantity, idempotencyKey } = input;
  if (![salesOrderId, recipeId, sourceWarehouseId, outputWarehouseId].every(mongoose.isObjectIdOrHexString)
    || !Number.isInteger(lineIndex) || lineIndex < 0 || lineIndex > 29) {
    throw fail('Choose a valid sales line, BOM, and warehouses.', 400, 'INVALID_BOARD_SALES_PLAN');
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
    if (!matches || previous.sourceSalesOrderLineIndex !== lineIndex || previous.plannedQuantity !== plannedQuantity) {
      throw fail('This request key is already attached to a different Board production plan.', 409, 'BOARD_PLAN_KEY_CONFLICT');
    }
    return { orderId: previous._id, duplicate: true };
  };
  let result;
  try {
    result = await runTransaction(async session => {
      const previous = await ProductionOrder.findOne(replayFilter).session(session).lean();
      if (previous) return matchPlan(previous);
      const order = await lockOpenBoardSale(companyId, salesOrderId, session);
      const line = order?.lines[lineIndex];
      if (!line) throw fail('This sales line is not awaiting dispatch.', 409, 'BOARD_SALES_LINE_CLOSED');
      if (await ProductionOrder.exists({ ...lineFilter, status: { $in: activeProductionOrderStatuses } }).session(session)) {
        throw fail('This sales line already has an open production plan.', 409, 'BOARD_ALREADY_PLANNED');
      }
      const output = await activeOutputItem(companyId, line.itemId, session);
      if (output.familyId?.code !== 'BOARD') throw fail('Select a Board sales line.', 400, 'NOT_A_BOARD_SALES_LINE');
      validateOrderLineQuantities([{ ...line, quantity: plannedQuantity }]);
      const [need] = await assessSalesFulfillment(companyId, [order], session, { boardDemand: true });
      const suggestedQuantity = need.lineQuantitiesToPlan[lineIndex];
      if (plannedQuantity > suggestedQuantity) {
        throw fail('Available stock or planned production changed. Refresh the sales demand before planning.',
          409, 'BOARD_PLANNED_QUANTITY_EXCEEDS_DEMAND', { suggestedQuantity });
      }
      const planned = await saveProductionDraft(companyId, actorId, { recipeId, sourceWarehouseId, outputWarehouseId }, {
        output, plannedQuantity, session,
        salesSource: { sourceSalesOrderId: order._id, sourceSalesOrderLineIndex: lineIndex,
          sourceSalesOrderNumber: order.number, sourceSalesPlanKey: idempotencyKey },
      });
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
    if (order.sourceSalesOrderId && !await lockOpenBoardSale(companyId, order.sourceSalesOrderId, session)) {
      throw fail('This sales order is no longer awaiting dispatch. Its Board draft cannot be released.',
        409, 'BOARD_SALES_LINE_CLOSED');
    }

    const materials = order.materials.filter(material => material.stage === 'RELEASE');
    const lines = await releaseMaterialLines(companyId, order, materials, input.lotSelections, session);
    const output = materials.length === 0
      ? await ItemMaster.findOne({ _id: order.outputItemId, companyId })
        .select('familyId').populate('familyId', 'code').session(session).lean()
      : null;
    if (output?.familyId?.code !== 'BOARD') {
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
  });
  return getProductionOrder(companyId, orderId);
}

async function boardOrder(companyId, orderId) {
  const order = await ProductionOrder.findOne({ _id: orderId, companyId })
    .populate({ path: 'outputItemId', populate: { path: 'familyId', select: 'code' } });
  if (!order) throw fail('Production Order was not found', 404, 'PRODUCTION_ORDER_NOT_FOUND');
  if (order.outputItemId?.familyId?.code !== 'BOARD') {
    throw fail('This workflow is only for Board Production Orders', 409, 'NOT_A_BOARD_ORDER');
  }
  return order;
}

export async function drawBoard(companyId, orderId, actorId, input = {}) {
  const order = await boardOrder(companyId, orderId);
  const actionKey = `board-draw:${order._id}`;
  const existing = await existingInventoryAction(companyId, actionKey);
  if (existing) {
    const receipt = existing.entries.find(entry => entry.direction === 'IN');
    if (receipt?.lotId && !order.outputLotIds.some(id => String(id) === String(receipt.lotId))) {
      order.outputLotIds = [receipt.lotId];
      order.actualOutputQuantity = receipt.quantity;
      order.status = 'IN_PROGRESS';
      order.updatedBy = actorId;
      await order.save();
    }
    return populatedOrder(ProductionOrder.findById(order._id));
  }
  if (!['RELEASED', 'IN_PROGRESS'].includes(order.status)) {
    throw fail('Board Order must be released before drawing', 409, 'ORDER_NOT_RELEASED');
  }
  if (order.outputLotIds.length) {
    throw fail('Board draw has already been posted for this Order', 409, 'BOARD_ALREADY_DRAWN');
  }
  const quantity = positive(input.quantity, 'quantity');
  const unitCost = order.materialValue / quantity;
  const result = await postReceipt(companyId, actorId, {
    idempotencyKey: actionKey,
    itemId: order.outputItemId._id,
    warehouseId: order.outputWarehouseId,
    quantity,
    unitCost,
    lotNo: input.lotNo || `${order.orderNo}-DRAW`,
    qualityStatus: 'HOLD',
    processStatus: 'DRAWN',
    sourceType: 'PRODUCTION_ORDER',
    sourceId: String(order._id),
    referenceType: 'PRODUCTION_ORDER',
    referenceId: String(order._id),
  });
  const lotId = result.transaction.entries.find(entry => entry.direction === 'IN')?.lotId;
  order.outputLotIds = [lotId];
  order.actualOutputQuantity = quantity;
  order.status = 'IN_PROGRESS';
  order.updatedBy = actorId;
  await order.save();
  return populatedOrder(ProductionOrder.findById(order._id));
}

export async function advanceBoardLot(companyId, orderId, actorId, input = {}) {
  const order = await boardOrder(companyId, orderId);
  if (!order.outputLotIds.some(id => String(id) === String(input.lotId))) {
    throw fail('Lot does not belong to this Board Order', 409, 'ORDER_LOT_MISMATCH');
  }
  await transitionLotProcess(companyId, actorId, {
    lotId: input.lotId,
    toProcessStatus: input.toProcessStatus,
    idempotencyKey:
      `board-stage:${order._id}:${input.lotId}:${normalizeCode(input.toProcessStatus)}`,
    referenceType: 'PRODUCTION_ORDER',
    referenceId: String(order._id),
  });
  return populatedOrder(ProductionOrder.findById(order._id));
}

export async function inspectBoardLot(companyId, orderId, actorId, input = {}) {
  const order = await boardOrder(companyId, orderId);
  const actionKey = `board-qc:${order._id}:${input.lotId}`;
  const existing = await existingInventoryAction(companyId, actionKey);
  if (existing) {
    const outputs = existing.entries.filter(entry => entry.direction === 'IN');
    const outputLotIds = outputs.map(entry => entry.lotId).filter(Boolean);
    order.outputLotIds = order.outputLotIds
      .filter(id => String(id) !== String(input.lotId))
      .concat(outputLotIds.filter(id =>
        !order.outputLotIds.some(current => String(current) === String(id))
      ));
    order.rejectedQuantity = outputs
      .filter(entry => entry.qualityStatus === 'REJECTED')
      .reduce((total, entry) => total + Number(entry.quantity || 0), 0);
    if (!outputs.some(entry => entry.qualityStatus === 'AVAILABLE')) {
      order.status = 'COMPLETED';
      order.completedAt ||= new Date();
    }
    order.updatedBy = actorId;
    await order.save();
    return populatedOrder(ProductionOrder.findById(order._id));
  }
  const lot = await InventoryLot.findOne({
    _id: input.lotId,
    companyId,
    itemId: order.outputItemId._id,
    processStatus: 'DRIED_AWAITING_QC',
    status: 'OPEN',
  }).lean();
  if (!lot) throw fail('Board lot is not awaiting QC', 409, 'BOARD_LOT_NOT_AWAITING_QC');
  const acceptedQuantity = Number(input.acceptedQuantity || 0);
  const rejectedQuantity = Number(input.rejectedQuantity || 0);
  if (
    acceptedQuantity < 0
    || rejectedQuantity < 0
    || Math.abs(acceptedQuantity + rejectedQuantity - lot.onHandQuantity) > 0.000001
  ) {
    throw fail('Accepted plus rejected quantity must equal the lot quantity', 400, 'QC_QUANTITY_MISMATCH');
  }
  const outputs = [];
  if (acceptedQuantity > 0) {
    outputs.push({
      itemId: order.outputItemId._id,
      warehouseId: lot.warehouseId,
      bin: lot.bin,
      quantity: acceptedQuantity,
      lotNo: `${lot.lotNo}-A`,
      qualityStatus: 'AVAILABLE',
      processStatus: 'DRIED_AWAITING_QC',
      costAllocationWeight: acceptedQuantity,
    });
  }
  if (rejectedQuantity > 0) {
    outputs.push({
      itemId: order.outputItemId._id,
      warehouseId: lot.warehouseId,
      bin: lot.bin,
      quantity: rejectedQuantity,
      lotNo: `${lot.lotNo}-R`,
      qualityStatus: 'REJECTED',
      processStatus: 'REJECTED',
      costAllocationWeight: rejectedQuantity,
    });
  }
  const result = await postConversion(companyId, actorId, {
    idempotencyKey: actionKey,
    referenceType: 'BOARD_QC',
    referenceId: String(order._id),
    inputs: [{
      itemId: order.outputItemId._id,
      warehouseId: lot.warehouseId,
      bin: lot.bin,
      lotNo: lot.lotNo,
      processStatus: 'DRIED_AWAITING_QC',
      qualityStatus: 'HOLD',
      quantity: lot.onHandQuantity,
    }],
    outputs,
  });
  const newLotIds = result.transaction.entries
    .filter(entry => entry.direction === 'IN')
    .map(entry => entry.lotId);
  order.outputLotIds = order.outputLotIds
    .filter(id => String(id) !== String(lot._id))
    .concat(newLotIds);
  order.rejectedQuantity = rejectedQuantity;
  if (acceptedQuantity === 0) {
    order.status = 'COMPLETED';
    order.completedAt = new Date();
  }
  order.updatedBy = actorId;
  await order.save();
  return populatedOrder(ProductionOrder.findById(order._id));
}

export async function packBoardLot(companyId, orderId, actorId, input = {}) {
  const order = await boardOrder(companyId, orderId);
  const actionKey = `board-pack:${order._id}:${input.lotId}`;
  const existing = await existingInventoryAction(companyId, actionKey);
  if (existing) {
    const packed = existing.entries.find(entry =>
      entry.direction === 'IN' && ['PACKED', 'AVAILABLE'].includes(entry.processStatus)
    );
    order.outputLotIds = order.outputLotIds
      .filter(id => String(id) !== String(input.lotId));
    if (
      packed?.lotId
      && !order.outputLotIds.some(id => String(id) === String(packed.lotId))
    ) {
      order.outputLotIds.push(packed.lotId);
    }
    for (const material of order.materials) {
      if (material.stage !== 'PACKING') continue;
      const issued = existing.entries
        .filter(entry =>
          entry.direction === 'OUT'
          && String(entry.itemId) === String(material.itemId)
        )
        .reduce((total, entry) => total + Number(entry.quantity || 0), 0);
      if (issued > 0) material.issuedQuantity = issued;
    }
    order.status = 'COMPLETED';
    order.completedAt ||= new Date();
    order.updatedBy = actorId;
    await order.save();
    return populatedOrder(ProductionOrder.findById(order._id));
  }
  const lot = await InventoryLot.findOne({
    _id: input.lotId,
    companyId,
    itemId: order.outputItemId._id,
    processStatus: 'EDGED',
    qualityStatus: 'AVAILABLE',
    status: 'OPEN',
  }).lean();
  if (!lot) throw fail('Accepted edged Board lot was not found', 409, 'BOARD_LOT_NOT_READY_TO_PACK');
  const recipe = await ManufacturingRecipe.findById(order.recipeId).lean();
  const packingLines = recipe.components.filter(component => component.stage === 'PACKING');
  const scale = lot.onHandQuantity / recipe.basisQuantity;
  const inputs = [{
    itemId: order.outputItemId._id,
    warehouseId: lot.warehouseId,
    bin: lot.bin,
    lotNo: lot.lotNo,
    processStatus: 'EDGED',
    qualityStatus: 'AVAILABLE',
    quantity: lot.onHandQuantity,
  }, ...packingLines.map(component => ({
    itemId: component.itemId,
    warehouseId: order.sourceWarehouseId,
    quantity: Number((component.quantity * scale).toFixed(6)),
  }))];
  const result = await postConversion(companyId, actorId, {
    idempotencyKey: actionKey,
    referenceType: 'BOARD_PACKING',
    referenceId: String(order._id),
    inputs,
    outputs: [{
      itemId: order.outputItemId._id,
      warehouseId: lot.warehouseId,
      bin: lot.bin,
      quantity: lot.onHandQuantity,
      lotNo: `${lot.lotNo}-${packingLines.length ? 'PK' : 'FG'}`,
      qualityStatus: 'AVAILABLE',
      processStatus: packingLines.length ? 'PACKED' : 'AVAILABLE',
      costAllocationWeight: 1,
    }],
  });
  const packedLot = result.transaction.entries.find(entry => entry.direction === 'IN')?.lotId;
  order.outputLotIds = order.outputLotIds
    .filter(id => String(id) !== String(lot._id))
    .concat(packedLot);
  for (const material of order.materials) {
    if (material.stage === 'PACKING') {
      const component = packingLines.find(row =>
        String(row.itemId) === String(material.itemId)
      );
      material.issuedQuantity = component
        ? Number((component.quantity * scale).toFixed(6))
        : material.issuedQuantity;
    }
  }
  order.status = 'COMPLETED';
  order.completedAt = new Date();
  order.updatedBy = actorId;
  await order.save();
  return populatedOrder(ProductionOrder.findById(order._id));
}

const attributeValue = (item, code) =>
  item.attributes?.find(attribute => attribute.code === code)?.normalizedValue ?? null;

export async function processChopping(companyId, actorId, input = {}) {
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
  return postConversion(companyId, actorId, {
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
  }, { chopping: true });
}

export async function listProductionOrders(companyId, query = {}) {
  const filter = { companyId };
  if (query.status) filter.status = normalizeCode(query.status);
  if (query.outputItemId) filter.outputItemId = query.outputItemId;
  if (query.outputFamilyCode) {
    const family = await ItemFamily.findOne({ companyId, code: normalizeCode(query.outputFamilyCode) }).select('_id').lean();
    if (!family) return [];
    const matchingItems = await ItemMaster.distinct('_id', { companyId, familyId: family._id, ...(query.outputItemId ? { _id: query.outputItemId } : {}) });
    filter.outputItemId = { $in: matchingItems };
  }
  const rows = ProductionOrder.find(filter).sort({ createdAt: -1 }).limit(200);
  if (query.view === 'summary') {
    return rows.select('orderNo outputItemId plannedQuantity actualOutputQuantity outputUom status outputWarehouseId sourceSalesOrderNumber')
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
