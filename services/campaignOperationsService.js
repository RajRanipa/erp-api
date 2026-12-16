import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { DateTime } from 'luxon';
import Campaign from '../models/Campaign.js';
import CampaignOperationEntry from '../models/CampaignOperationEntry.js';
import InventoryLot from '../models/InventoryLot.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import ProductionOrder from '../models/ProductionOrder.js';
import Warehouse from '../models/Warehouse.js';
import { formatShotName } from '../utils/displayName.js';
import { AppError } from '../utils/errorHandler.js';
import { FACTORY_TIME_ZONE, factoryOccurrence, factoryOccurrenceFromDate } from '../utils/factoryDate.js';
import { stockItemSearchFilter } from './itemMasterService.js';
import {
  postIssueInSession, postMaterialIssueInSession, postReceiptInSession, reverseMixingMaterialIssueInSession, runTransaction,
} from './inventoryService.js';
import {
  buildCampaignOperationsSummary, buildCampaignTimelineSummary,
} from './campaignOperationsSummary.js';

const ENTRY_TYPES = ['MIX', 'METER', 'GRADE', 'PAUSE', 'RESUME', 'OUTPUT'];
const GRADES = ['1260', 'INTERMEDIATE', '1425'];
const MIX_GRADES = ['1260', '1425'];
const MIX_FAMILIES = ['ALUMINA', 'SILICA', 'ZIRCONIA', 'SHORTS'];
const MIX_UNIT = /^kg$/i;
const OUTPUT_FAMILIES = ['BLANKET', 'BULK', 'ET', 'MODULE_STRIP'];
const STOCK_OUTPUT_TYPES = ['BULK', 'ET', 'NC', 'MODULE_STRIP'];
const FINISHED_FAMILIES = ['BLANKET', 'BULK', 'BOARD', 'MODULE'];
const COUNTED_UNITS = ['roll', 'rolls', 'bag', 'bags', 'nos', 'pieces', 'piece', 'pcs', 'pc', 'box'];
const NORMAL_PRIORITY = 2;
const PRIORITIES = [1, NORMAL_PRIORITY, 3];

const fail = (message, code, statusCode = 400) => new AppError(message, { code, statusCode });
const string = value => typeof value === 'string' ? value.trim() : '';
const idOf = value => String(value?._id ?? value ?? '');
const objectId = (value, label) => {
  if (!mongoose.isObjectIdOrHexString(value)) throw fail(`Invalid ${label}`, 'INVALID_CAMPAIGN_OPERATIONS_ID');
  return new mongoose.Types.ObjectId(value);
};
const round = value => Math.round(value * 1e6) / 1e6;

function number(value, label, { zero = false, whole = false } = {}) {
  const parsed = typeof value === 'number' ? value : NaN;
  const scaled = round(parsed);
  if (!Number.isFinite(scaled) || (zero ? scaled < 0 : scaled <= 0)
    || (whole && !Number.isSafeInteger(parsed))) {
    throw fail(`${label} must be ${whole ? 'a whole number' : 'a number'} ${zero ? 'at least zero' : 'greater than zero'}`,
      'INVALID_CAMPAIGN_OPERATIONS_QUANTITY');
  }
  return scaled;
}

function text(value, label, max, required = false) {
  const trimmed = string(value);
  if ((required && !trimmed) || trimmed.length > max) {
    throw fail(`${label} ${required ? 'is required and ' : ''}must be at most ${max} characters`,
      'INVALID_CAMPAIGN_OPERATIONS_TEXT');
  }
  return trimmed;
}

function choose(value, choices, label) {
  if (!choices.includes(value)) throw fail(`Select a valid ${label}`, 'INVALID_CAMPAIGN_OPERATIONS_TYPE');
  return value;
}

async function getCampaign(companyId, campaignId) {
  const campaign = await Campaign.findOne({ _id: campaignId, companyId }).lean();
  if (!campaign) throw fail('Campaign not found', 'CAMPAIGN_NOT_FOUND', 404);
  return campaign;
}

function itemOption(item, withSpecs) {
  const type = item.familyId?.code ?? '';
  const classification = item.attributes?.find(attribute => attribute.code === 'classification_temperature');
  const grade = string(classification?.normalizedValue) || null;
  const uom = string(item.baseUom).toLowerCase();
  const option = { _id: item._id, itemId: item._id, sku: item.sku, name: formatShotName(item.name, type), uom, type, grade };
  if (withSpecs) {
    option.baseUom = uom;
    option.familyId = type === 'SHORTS' ? { ...item.familyId, name: formatShotName(item.familyId.name, type) } : item.familyId;
    option.attributes = (item.attributes ?? []).map(row => ({
      code: row.code,
      normalizedValue: row.normalizedValue,
      displayValue: row.displayValue,
      unit: row.unit,
      valueString: row.valueString,
      valueNumber: row.valueNumber,
      valueBoolean: row.valueBoolean,
      valueDate: row.valueDate,
      valueRef: row.valueRef,
    }));
  }
  return option;
}

function itemSelection(filter, withSpecs) {
  return ItemMaster.find(filter).select('sku name baseUom familyId attributes')
    .populate('familyId', withSpecs ? 'code name' : 'code').lean();
}

async function findItems(companyId, families, {
  ids, search, alternateSearch, limit = 50, withSpecs = false, uom, grade, mixGrade,
} = {}) {
  const familyRows = await ItemFamily.find({ companyId, code: { $in: families }, status: 'active' })
    .select('_id code').lean();
  const filter = {
    companyId,
    status: 'active',
    familyId: { $in: familyRows.map(row => row._id) },
    'capabilities.inventory': true,
  };
  if (ids) filter._id = { $in: ids };
  if (uom) filter.baseUom = uom;
  if (grade) filter.attributes = { $elemMatch: { code: 'classification_temperature', normalizedValue: grade } };
  if (mixGrade) {
    const shotFamilyIds = familyRows.filter(family => family.code === 'SHORTS').map(family => family._id);
    filter.$or = [
      { familyId: { $nin: shotFamilyIds } },
      { attributes: { $elemMatch: { code: 'classification_temperature', normalizedValue: mixGrade } } },
    ];
  }
  if (search) {
    const match = stockItemSearchFilter(search);
    filter.$and = [alternateSearch && alternateSearch !== search
      ? { $or: [match, stockItemSearchFilter(alternateSearch)] }
      : match];
  }
  const query = itemSelection(filter, withSpecs).sort({ name: 1, sku: 1 });
  if (!ids) query.limit(limit);
  return (await query).map(item => itemOption(item, withSpecs));
}

function targetSnapshot(item, quantity, priority) {
  const { itemId, sku, name, uom, type, familyId, attributes } = item;
  return { itemId, sku, name, uom, type, quantity, priority, familyId, attributes };
}

function targetPriority(value) {
  if (value === undefined) return NORMAL_PRIORITY;
  if (!PRIORITIES.includes(value)) {
    throw fail('Choose priority 1 (First), 2 (Normal) or 3 (Later)', 'INVALID_CAMPAIGN_TARGET_PRIORITY');
  }
  return value;
}

function comparePriorities(left, right) {
  return left.priority - right.priority;
}

async function planHistoryWithItemSpecs(companyId, history) {
  // Plans created before specifications were saved can still use the picker.
  // Use current item data only for fields that the revision never recorded.
  const ids = new Set(history.flatMap(revision => (revision.targets ?? [])
    .filter(target => !Array.isArray(target.attributes) || !target.familyId)
    .map(target => idOf(target.itemId))
    .filter(id => mongoose.isObjectIdOrHexString(id))));
  const items = ids.size
    ? await itemSelection({ companyId, _id: { $in: [...ids] } }, true)
    : [];
  const byId = new Map(items.map(item => [idOf(item), itemOption(item, true)]));
  return history.map(revision => ({
    ...revision,
    targets: (revision.targets ?? []).map(target => {
      const item = byId.get(idOf(target.itemId));
      return {
        ...target,
        baseUom: target.uom,
        type: target.type || item?.type,
        attributes: target.attributes ?? item?.attributes ?? [],
        familyId: target.familyId ?? item?.familyId ?? null,
        priority: target.priority ?? NORMAL_PRIORITY,
      };
    }).sort(comparePriorities),
  }));
}

export async function getCampaignOperationItems(companyId, id, query = {}) {
  const campaignId = objectId(id, 'Campaign identifier');
  await getCampaign(companyId, campaignId);
  const kind = choose(query.kind ?? 'OUTPUT', ['OUTPUT', 'MIX', 'OPERATOR_OUTPUT'], 'item group');
  if (kind === 'MIX') return findMixingMaterialItems(companyId, query);
  const families = kind === 'OUTPUT' ? FINISHED_FAMILIES : OUTPUT_FAMILIES;
  const search = text(query.search, 'Search', 100);
  const selectedFamilies = query.familyCode == null ? families : [choose(query.familyCode, families, 'item family')];
  const grade = query.grade == null ? undefined : choose(query.grade, MIX_GRADES, 'item grade');
  return findItems(companyId, selectedFamilies, { search, grade, withSpecs: true });
}

export function findMixingMaterialItems(company, query = {}) {
  const companyId = objectId(company, 'company identifier');
  const search = text(query.search, 'Search', 100).replace(/\b(?:shots?|shorts?)\b/gi, 'shot');
  const alternateSearch = search.replace(/\bshot\b/gi, 'short');
  const mixGrade = query.grade == null ? undefined : choose(query.grade, MIX_GRADES, 'mix grade');
  return findItems(companyId, MIX_FAMILIES, { search, alternateSearch, limit: search ? 50 : 100, uom: MIX_UNIT, mixGrade, withSpecs: true });
}

function activeWarehouseOptions(companyId) {
  return Warehouse.find({ companyId, status: 'active' }).select('code name').sort({ name: 1, code: 1 });
}

async function activeStripPackagingItems(companyId, { itemId, session } = {}) {
  const family = await ItemFamily.findOne({ companyId, code: 'PLASTIC_BAG', status: 'active' })
    .select('itemClassId').session(session ?? null).lean();
  if (!family) return [];
  const query = ItemMaster.find({
    companyId, familyId: family._id, itemClassId: family.itemClassId, status: 'active',
    'capabilities.inventory': true, 'capabilities.consumable': true,
    ...(itemId ? { _id: itemId } : {}),
  }).select('name sku baseUom').session(session ?? null).lean();
  if (!itemId) query.sort({ name: 1, sku: 1 }).limit(240);
  return query;
}

export function listMixingWarehouses(company) {
  return activeWarehouseOptions(objectId(company, 'company identifier')).lean();
}

async function resolveMixingWarehouse(companyId, warehouseId, session) {
  const available = activeWarehouseOptions(companyId).session(session);
  if (warehouseId) {
    const [selected] = await available.where('_id').equals(warehouseId).limit(1).lean();
    if (selected) return selected;
    throw fail('Choose an active material warehouse for this company', 'INVALID_MIXING_WAREHOUSE', 404);
  }
  const warehouses = await available.limit(2).lean();
  if (warehouses.length === 1) return warehouses[0];
  if (!warehouses.length) {
    throw fail('Set up an active material warehouse before recording a mix', 'MIXING_WAREHOUSE_REQUIRED', 409);
  }
  throw fail('Choose the warehouse the mixing materials came from', 'MIXING_WAREHOUSE_REQUIRED');
}

export async function getCampaignOperations(company, id, { view } = {}) {
  const companyId = objectId(company, 'company identifier');
  const campaignId = objectId(id, 'Campaign identifier');
  const source = await getCampaign(companyId, campaignId);
  const { operationsPlan, operationsEntryVersion, ...campaign } = source;
  const revision = operationsPlan?.revision ?? 0;
  const operatorView = view === 'log';
  const entriesQuery = CampaignOperationEntry.find({ companyId, campaignId }).sort({ at: -1, _id: -1 }).lean();
  if (operatorView) entriesQuery.limit(60);
  const [history, entries, mixItems, outputGroups, timeline, outputWarehouses, stripPackagingItems] = await Promise.all([
    planHistoryWithItemSpecs(companyId, operationsPlan?.history ?? []),
    entriesQuery,
    operatorView && source.status === 'RUNNING' ? findMixingMaterialItems(companyId) : [],
    operatorView && source.status === 'RUNNING'
      ? Promise.all(OUTPUT_FAMILIES.map(family => findItems(companyId, [family], { limit: 240, withSpecs: true }))) : [],
    operatorView ? CampaignOperationEntry.find({
      companyId, campaignId, active: true, type: { $in: ['METER', 'PAUSE', 'RESUME'] },
    }).sort({ at: 1, _id: 1 }).lean() : [],
    source.status === 'RUNNING' ? activeWarehouseOptions(companyId).lean() : [],
    source.status === 'RUNNING' ? activeStripPackagingItems(companyId) : [],
  ]);
  const targets = history.at(-1)?.targets ?? [];
  const presentedEntries = entries.map(entry => entry.type !== 'MIX' ? entry : {
    ...entry,
    materials: entry.materials?.map(row => ({ ...row, name: formatShotName(row.name, row.family) })),
  });
  const summary = operatorView ? buildCampaignTimelineSummary(campaign, timeline)
    : await buildCampaignOperationsSummary({
      companyId, campaign, targets, entries: presentedEntries.filter(row => row.active).reverse(),
    });
  return {
    campaign,
    plan: { revision, targets, history: [...history].reverse() },
    entries: presentedEntries,
    summary,
    options: {
      mixItems, outputItems: outputGroups.flat(), outputWarehouses,
      stripPackagingItems: stripPackagingItems.map(item => ({ ...item, uom: item.baseUom })),
    },
  };
}

export async function saveCampaignPlan(company, id, actorId, input = {}) {
  const companyId = objectId(company, 'company identifier');
  const campaignId = objectId(id, 'Campaign identifier');
  const campaign = await getCampaign(companyId, campaignId);
  if (campaign.status === 'COMPLETED') throw fail('Completed Campaign plans are closed', 'CAMPAIGN_PLAN_CLOSED', 409);
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
    throw fail('A plan revision is required', 'CAMPAIGN_PLAN_REVISION_REQUIRED');
  }
  const version = input.revision;
  if ((campaign.operationsPlan?.revision ?? 0) !== version) {
    throw fail('The plan changed. Reload it before saving.', 'CAMPAIGN_PLAN_STALE', 409);
  }
  const note = text(input.note, 'Reason for revising the plan', 500, version > 0);
  if (!Array.isArray(input.targets) || input.targets.length > 200 || (!version && !input.targets.length)) {
    throw fail('Provide up to 200 targets, with at least one for the first plan', 'INVALID_CAMPAIGN_TARGETS');
  }
  const targetIds = input.targets.map(row => objectId(row?.itemId, 'target item'));
  if (new Set(targetIds.map(String)).size !== targetIds.length) {
    throw fail('Each finished item can appear once in the plan', 'DUPLICATE_CAMPAIGN_TARGET');
  }
  const [items, previousPlan] = await Promise.all([
    findItems(companyId, FINISHED_FAMILIES, { ids: targetIds, withSpecs: true }),
    planHistoryWithItemSpecs(companyId, (campaign.operationsPlan?.history ?? []).slice(-1)),
  ]);
  const itemsById = new Map(items.map(item => [idOf(item.itemId), item]));
  const previousTargets = new Map((previousPlan[0]?.targets ?? []).map(row => [idOf(row.itemId), row]));
  const targets = input.targets.map((row, index) => {
    const key = String(targetIds[index]);
    const previous = previousTargets.get(key);
    const item = itemsById.get(key) ?? previous;
    if (!item) throw fail('Select an active finished item for each new target', 'INVALID_CAMPAIGN_TARGET_ITEM');
    const quantity = number(row.quantity, 'Target quantity', { whole: COUNTED_UNITS.includes(item.uom) });
    const priority = targetPriority(row.priority === undefined ? previous?.priority : row.priority);
    return targetSnapshot(item, quantity, priority);
  }).sort(comparePriorities);
  const revision = { revision: version + 1, at: new Date(), by: actorId, note, targets };
  const result = await Campaign.updateOne({
    _id: campaignId,
    companyId,
    status: { $in: ['PLANNED', 'RUNNING'] },
    ...(version === 0 ? {
      $or: [{ 'operationsPlan.revision': 0 }, { 'operationsPlan.revision': { $exists: false } }],
    } : { 'operationsPlan.revision': version }),
  }, {
    $set: { 'operationsPlan.revision': revision.revision },
    $push: { 'operationsPlan.history': revision },
  }, { runValidators: true });
  if (result.modifiedCount !== 1) throw fail('The plan changed. Reload it before saving.', 'CAMPAIGN_PLAN_STALE', 409);
  return getCampaignOperations(companyId, campaignId);
}

function entryTime(value, campaign, { mixing = false } = {}) {
  let at;
  if (mixing) {
    if (value == null || (typeof value === 'string' && !value.trim())) {
      throw fail('Enter the batch date (IST)', 'MIX_BATCH_TIME_REQUIRED');
    }
    const timestamp = string(value);
    if (!/T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp)) {
      throw fail('Enter a valid batch date and time (IST)', 'INVALID_CAMPAIGN_ENTRY_TIME');
    }
    const parsed = DateTime.fromISO(timestamp, { setZone: true });
    if (!parsed.isValid) throw fail('Enter a valid batch date and time (IST)', 'INVALID_CAMPAIGN_ENTRY_TIME');
    if (parsed.toMillis() > Date.now()) {
      throw fail('Batch date and time cannot be in the future', 'INVALID_CAMPAIGN_ENTRY_TIME');
    }
    at = parsed.toJSDate();
  } else {
    at = value == null ? new Date() : new Date(value);
    if (!Number.isFinite(at.getTime()) || (value != null && typeof value !== 'string')
      || at.getTime() > Date.now() + 120_000) {
      throw fail('Enter a valid event time that has already occurred', 'INVALID_CAMPAIGN_ENTRY_TIME');
    }
  }
  // Campaign dates are stored as calendar dates. Interpret them on the factory clock.
  const startDay = DateTime.fromJSDate(campaign.startDate, { zone: 'utc' }).toISODate();
  if (at < DateTime.fromISO(startDay, { zone: FACTORY_TIME_ZONE }).toJSDate()) {
    throw fail('This event is before the Campaign start date', 'CAMPAIGN_ENTRY_BEFORE_START');
  }
  return at;
}

async function mixFields(companyId, input) {
  const grade = choose(input.grade, MIX_GRADES, 'mix grade');
  if (!Array.isArray(input.materials) || !input.materials.length || input.materials.length > 24) {
    throw fail('Record the actual weight of one to 24 materials', 'INVALID_CAMPAIGN_MIX_MATERIALS');
  }
  const ids = input.materials.map(row => objectId(row?.itemId, 'mix material'));
  const keys = ids.map(String);
  if (new Set(keys).size !== keys.length) throw fail('Combine repeated rows for the same material', 'DUPLICATE_MIX_MATERIAL');
  const items = new Map((await findItems(companyId, MIX_FAMILIES, { ids, withSpecs: true })).map(item => [idOf(item.itemId), item]));
  const materials = input.materials.map((row, index) => {
    const item = items.get(keys[index]);
    if (item?.uom !== 'kg') throw fail('Select an active mixing material stocked in kg', 'INVALID_MIX_MATERIAL');
    if ((item.type === 'SHORTS' || item.grade) && item.grade !== grade) {
      throw fail('The material must have the same classification temperature as the mix', 'MIX_GRADE_MISMATCH');
    }
    const chemicalGrade = item.attributes.find(attribute => attribute.code === 'chemical_grade');
    return {
      itemId: item.itemId, name: item.name, sku: item.sku, family: item.type,
      chemicalGrade: chemicalGrade?.displayValue || chemicalGrade?.normalizedValue,
      weightKg: number(row.weightKg, 'Material weight'),
    };
  });
  const approvedShortsKg = input.approvedShortsKg == null ? undefined
    : number(input.approvedShortsKg, 'Shot quantity decided by the manager', { zero: true });
  return { grade, materials, approvedShortsKg, batchNo: text(input.batchNo, 'Mix batch number', 80).toUpperCase() };
}

function moduleStripFields(input, outputType, outputWarehouseId) {
  const { stripDisposition, productionOrderId, packagingItemId, packagingWarehouseId, packagingQuantity } = input;
  if ([stripDisposition, productionOrderId, packagingItemId, packagingWarehouseId, packagingQuantity]
    .every(value => value === undefined)) return {};
  if (outputType !== 'MODULE_STRIP' || !outputWarehouseId) {
    throw fail('Choose a warehouse and Module Strip item for a handoff or stocked strip receipt', 'INVALID_MODULE_STRIP_ROUTE');
  }
  const route = choose(stripDisposition, ['DIRECT_WIP', 'STOCK'], 'Module Strip disposition');
  if (route === 'DIRECT_WIP') {
    if ([packagingItemId, packagingWarehouseId, packagingQuantity].some(value => value !== undefined)) {
      throw fail('Packaging applies only to stocked Module Strip', 'INVALID_MODULE_STRIP_PACKAGING');
    }
    return { stripDisposition: route, productionOrderId: objectId(productionOrderId, 'Module order') };
  }
  if (productionOrderId !== undefined) {
    throw fail('A Module order applies only to a direct handoff', 'INVALID_MODULE_STRIP_ROUTE');
  }
  return {
    stripDisposition: route,
    packagingItemId: objectId(packagingItemId, 'plastic bag item'),
    packagingWarehouseId: packagingWarehouseId === undefined
      ? outputWarehouseId : objectId(packagingWarehouseId, 'packaging warehouse'),
    packagingQuantity: number(packagingQuantity, 'Actual plastic bag quantity'),
  };
}

async function outputFields(companyId, input) {
  const outputType = choose(input.outputType, ['BLANKET', 'BULK', 'ET', 'NC', 'MODULE_STRIP'], 'output type');
  const grade = choose(input.grade, GRADES, 'output grade');
  const family = outputType === 'NC' ? 'BLANKET' : outputType;
  const isIntermediateBulk = grade === 'INTERMEDIATE' && outputType === 'BULK';
  const canUseUnmappedItem = ['NC', 'ET'].includes(outputType) || (grade === 'INTERMEDIATE' && outputType !== 'BULK');
  let item;
  if (input.itemId) {
    const itemId = objectId(input.itemId, 'output item');
    [item] = await findItems(companyId, [family], { ids: [itemId] });
    if (!item || (item.grade !== (isIntermediateBulk ? '1425' : grade))) {
      throw fail('Select an output item that matches the type and temperature', 'OUTPUT_ITEM_MISMATCH');
    }
  } else if (!canUseUnmappedItem) {
    throw fail('Select an item for this output', 'OUTPUT_ITEM_REQUIRED');
  }
  const weightKg = number(input.weightKg, 'Output weight');
  const uom = item?.uom ?? { BLANKET: 'roll', BULK: 'bag', ET: 'kg', NC: 'roll', MODULE_STRIP: 'nos' }[outputType];
  const gatewayRef = text(input.gatewayRef, 'Gateway record reference', 160) || undefined;
  const outputWarehouseId = input.warehouseId == null || input.warehouseId === ''
    ? undefined : objectId(input.warehouseId, 'output warehouse');
  if (outputWarehouseId && (!item || !STOCK_OUTPUT_TYPES.includes(outputType) || gatewayRef)) {
    throw fail('Choose a mapped product and a separate manual output for the stock receipt', 'INVALID_CAMPAIGN_OUTPUT_RECEIPT');
  }
  return {
    outputType, grade, uom, weightKg,
    quantity: uom === 'kg' ? weightKg : number(input.quantity, 'Output quantity', { whole: true }),
    itemId: item?.itemId, name: item?.name, sku: item?.sku,
    reference: text(input.reference, 'Output reference', 120, true).toUpperCase(),
    gatewayRef, outputWarehouseId,
    ...moduleStripFields(input, outputType, outputWarehouseId),
  };
}

async function validateDirectStripHandoff(entry, session) {
  const { companyId, productionOrderId, itemId, outputWarehouseId, grade, quantity } = entry;
  // Touch the Draft order inside the same transaction that reserves its strip quantity.
  const order = await ProductionOrder.findOneAndUpdate({
    companyId, _id: productionOrderId, status: 'DRAFT', sourceWarehouseId: outputWarehouseId,
    materials: { $elemMatch: { itemId, stage: 'RELEASE' } },
  }, { $inc: { __v: 1 } }, { session }).select('outputItemId materials').lean();
  const moduleFamily = await ItemFamily.findOne({ companyId, code: 'MODULE', status: 'active' })
    .select('_id').session(session).lean();
  if (!order || !moduleFamily || !await ItemMaster.exists({
    companyId, _id: order.outputItemId, familyId: moduleFamily._id, status: 'active',
    attributes: { $elemMatch: { code: 'classification_temperature', normalizedValue: grade } },
  }).session(session)) {
    throw fail('Choose a draft Module order in this warehouse with the matching temperature and strip in its BOM',
      'INVALID_MODULE_STRIP_ORDER', 409);
  }
  const planned = round(order.materials.reduce((total, row) => row.stage === 'RELEASE' && idOf(row.itemId) === idOf(itemId)
    ? total + row.plannedQuantity : total, 0));
  const [existing] = await CampaignOperationEntry.aggregate([
    { $match: { companyId, productionOrderId, itemId, active: true, stripDisposition: 'DIRECT_WIP' } },
    { $group: { _id: null, quantity: { $sum: '$quantity' } } },
  ]).session(session);
  if (round((existing?.quantity ?? 0) + quantity) > planned) {
    throw fail('This handoff exceeds the remaining strip quantity on the Module order', 'MODULE_STRIP_ORDER_QUANTITY_EXCEEDED', 409);
  }
}

async function issueStripPackaging(entry, session) {
  const { companyId, campaignId, by, reference, packagingItemId, packagingWarehouseId, packagingQuantity } = entry;
  const [bag] = await activeStripPackagingItems(companyId, { itemId: packagingItemId, session });
  if (!bag) throw fail('Choose an active inventory Plastic Bag item', 'INVALID_MODULE_STRIP_PACKAGING', 409);
  const { transaction } = await postIssueInSession(companyId, by, {
    idempotencyKey: `campaign-strip-packing:${campaignId}:${reference}`,
    itemId: packagingItemId,
    warehouseId: packagingWarehouseId,
    quantity: packagingQuantity,
    referenceType: 'CAMPAIGN_STRIP_PACKING',
    referenceId: String(entry._id),
    effectiveAt: entry.at,
    note: `Plastic bags used for Module Strip ${reference}`,
  }, session);
  if (transaction.type !== 'ISSUE' || transaction.referenceType !== 'CAMPAIGN_STRIP_PACKING'
    || transaction.referenceId !== String(entry._id)) {
    throw fail('This strip packaging reference is already used by another transaction', 'MODULE_STRIP_PACKAGING_REFERENCE_CONFLICT', 409);
  }
  entry.outputPackagingInventoryTransactionId = transaction._id;
  entry.outputPackagingInventoryTransactionNo = transaction.transactionNo;
  const quantityPerStrip = packagingQuantity / entry.quantity;
  const packingLabel = 'Plastic Bag';
  return {
    unitCost: transaction.totalValueOut / entry.quantity,
    packing: {
      packingLabel,
      packingKey: `PACK-${createHash('sha256').update(`plastic bag|${packagingItemId}:${quantityPerStrip}`).digest('hex').slice(0, 20).toUpperCase()}`,
      packagingComponents: [{ itemId: packagingItemId, quantity: quantityPerStrip, uom: bag.baseUom }],
    },
  };
}

async function receiveCampaignOutput(entry, session) {
  const { companyId, campaignId, by, itemId, outputType, outputWarehouseId, reference } = entry;
  const machineReferences = [{ recordId: reference }, { inventorySerialNo: reference }];
  if (mongoose.isObjectIdOrHexString(reference)) machineReferences.push({ _id: reference });
  const composite = /^([^:]+):([^:]+):(\d+)$/.exec(reference);
  if (composite) {
    const [, gatewayId, recordId, scaleNo] = composite;
    machineReferences.push({ gatewayId, recordId, scaleNo: Number(scaleNo) });
  }
  const collation = { locale: 'en', strength: 2 };
  const machineRecorded = await ProductionBlanketRoll.exists({ companyId, campaign: campaignId, $or: machineReferences })
    .collation(collation).session(session);
  const receipts = await InventoryTransaction.find({
    companyId, referenceId: reference, 'entries.itemId': itemId,
    referenceType: { $in: ['MANUAL_PRODUCTION', 'GATEWAY_FALLBACK', 'CAMPAIGN_OUTPUT'] },
  }).select('entries.lotId').collation(collation).session(session).lean();
  const priorLotIds = receipts.flatMap(receipt => receipt.entries.map(line => line.lotId).filter(Boolean));
  if (machineRecorded || (priorLotIds.length > 0 && await InventoryLot.exists({
    companyId, campaignId, itemId, _id: { $in: priorLotIds },
  }).session(session))) {
    throw fail('This output reference already exists in production or stock', 'CAMPAIGN_OUTPUT_ALREADY_RECEIVED', 409);
  }
  const item = await ItemMaster.findOne({
    companyId, _id: itemId, status: 'active', 'capabilities.manufacturable': true,
  }).select('catchUom baseUom catchMode').session(session).lean();
  if (!item) throw fail('Choose an active manufacturable output item', 'INVALID_CAMPAIGN_OUTPUT_RECEIPT');
  if (entry.stripDisposition && (item.baseUom !== 'nos' || item.catchUom !== 'kg' || item.catchMode !== 'MEASURED')) {
    throw fail('Module Strip must be counted in nos and carry its measured weight in kg', 'INVALID_MODULE_STRIP_UOM');
  }
  const directStrip = entry.stripDisposition === 'DIRECT_WIP';
  if (directStrip) await validateDirectStripHandoff(entry, session);
  const packed = entry.stripDisposition === 'STOCK' ? await issueStripPackaging(entry, session) : null;
  const qualityStatus = outputType === 'NC' ? 'REJECTED' : (directStrip ? 'HOLD' : 'AVAILABLE');
  const { transaction } = await postReceiptInSession(companyId, by, {
    idempotencyKey: `campaign-output:${campaignId}:${outputType}:${reference}`,
    itemId,
    warehouseId: outputWarehouseId,
    campaignId,
    quantity: entry.quantity,
    catchQuantity: item.catchUom === 'kg' && item.baseUom !== 'kg' ? entry.weightKg : undefined,
    sourceType: 'CAMPAIGN_OUTPUT',
    sourceId: String(entry._id),
    referenceType: 'CAMPAIGN_OUTPUT',
    referenceId: reference,
    ...(entry.stripDisposition && { lotNo: `MSTRIP-${entry._id}` }),
    ...(packed && { unitCost: packed.unitCost }),
    manufacturedAt: entry.at,
    effectiveAt: entry.at,
    qualityStatus,
    processStatus: outputType === 'NC' ? 'REJECTED' : (packed ? 'PACKED' : 'AVAILABLE'),
    note: entry.note,
  }, session, packed ? { packing: packed.packing } : undefined);
  if (transaction.type !== 'RECEIPT' || transaction.referenceType !== 'CAMPAIGN_OUTPUT'
    || transaction.referenceId !== reference || !transaction.entries?.[0]?.lotId) {
    throw fail('This campaign output reference is already used by another transaction', 'CAMPAIGN_OUTPUT_REFERENCE_CONFLICT', 409);
  }
  entry.outputInventoryTransactionId = transaction._id;
  entry.outputInventoryTransactionNo = transaction.transactionNo;
  entry.outputInventoryLotId = transaction.entries[0].lotId;
}

async function entryFields(companyId, campaign, input) {
  const type = choose(input.type, ENTRY_TYPES, 'entry type');
  const occurrence = type === 'MIX' && (input.date !== undefined || input.time !== undefined)
    ? factoryOccurrence(input, 'Batch') : null;
  // Keep the existing chronological field for Campaign queries. When only a date
  // is known, its day boundary is used for ordering and the displayed time is null.
  const at = entryTime(occurrence?.at.toISOString() ?? input.at, campaign, { mixing: type === 'MIX' });
  const common = { type, at, note: text(input.note, 'Note', 500) };
  switch (type) {
    case 'MIX': return {
      ...common,
      ...factoryOccurrenceFromDate(at),
      ...(occurrence && { date: occurrence.date, time: occurrence.time }),
      warehouseId: input.warehouseId == null || input.warehouseId === ''
        ? undefined : objectId(input.warehouseId, 'material warehouse'),
      ...await mixFields(companyId, input),
    };
    case 'OUTPUT': return { ...common, ...await outputFields(companyId, input) };
    case 'GRADE': return { ...common, grade: choose(input.grade, GRADES, 'production grade') };
    case 'PAUSE': return { ...common, reason: text(input.reason, 'Downtime reason', 240, true) };
    case 'RESUME': return common;
    case 'METER': return {
      ...common,
      meterRole: choose(input.meterRole, ['START', 'READING', 'END'], 'meter reading type'),
      kwh: number(input.kwh, 'Cumulative meter reading', { zero: true }),
    };
    default: throw fail('Select a valid entry type', 'INVALID_CAMPAIGN_OPERATIONS_TYPE');
  }
}

function validateTimeline(entries) {
  let paused = false;
  let lastReading;
  let ended = false;
  for (const entry of entries) {
    if (entry.type === 'PAUSE') {
      if (paused) throw fail('Record the restart before adding another line pause', 'CAMPAIGN_ALREADY_PAUSED', 409);
      paused = true;
    }
    if (entry.type === 'RESUME') {
      if (!paused) throw fail('Record a line pause before its restart', 'CAMPAIGN_NOT_PAUSED', 409);
      paused = false;
    }
    if (entry.type !== 'METER') continue;
    if (lastReading === undefined && entry.meterRole !== 'START') {
      throw fail('Record the opening furnace meter reading first', 'FURNACE_METER_START_REQUIRED', 409);
    }
    if (lastReading !== undefined && (entry.meterRole === 'START' || ended)) {
      throw fail('Only one opening and closing reading are allowed, with other readings in between', 'FURNACE_METER_SEQUENCE', 409);
    }
    if (lastReading !== undefined && entry.kwh < lastReading) {
      throw fail('Cumulative readings must stay the same or increase', 'FURNACE_METER_DECREASED', 409);
    }
    lastReading = entry.kwh;
    ended = entry.meterRole === 'END';
  }
}

const timelineType = type => ['PAUSE', 'RESUME'].includes(type) ? { $in: ['PAUSE', 'RESUME'] } : type;
const isTimeline = type => ['PAUSE', 'RESUME', 'METER'].includes(type);

async function withCampaignLock(companyId, campaignId, allowCompleted, callback) {
  return runTransaction(async session => {
    const campaign = await Campaign.findOneAndUpdate({
      companyId, _id: campaignId, status: { $in: allowCompleted ? ['RUNNING', 'COMPLETED'] : ['RUNNING'] },
    }, { $inc: { operationsEntryVersion: 1 } }, { session, new: true }).lean();
    if (!campaign) throw fail('Entries require a running Campaign', 'CAMPAIGN_NOT_RUNNING', 409);
    return callback(campaign, session);
  });
}

async function issueMixingMaterials(entry, session) {
  const warehouse = await resolveMixingWarehouse(entry.companyId, entry.warehouseId, session);
  const { transaction } = await postMaterialIssueInSession(entry.companyId, entry.by, {
    idempotencyKey: `mixing-materials:${entry._id}`,
    referenceType: 'MIXING_BATCH',
    referenceId: String(entry._id),
    note: `Materials used in ${entry.batchNo}`,
    lines: entry.materials.map(material => ({
      itemId: material.itemId,
      warehouseId: warehouse._id,
      quantity: material.weightKg,
    })),
  }, session);
  if (transaction.type !== 'ISSUE' || transaction.referenceType !== 'MIXING_BATCH'
    || transaction.referenceId !== String(entry._id)) {
    throw fail('This batch stock reference is used by another transaction', 'MIXING_STOCK_REFERENCE_CONFLICT', 409);
  }
  return {
    warehouseId: warehouse._id,
    warehouse,
    inventoryTransactionId: transaction._id,
    inventoryTransactionNo: transaction.transactionNo,
  };
}

function sameRequest(existing, requestHash) {
  if (existing.requestHash !== requestHash) {
    throw fail('This request was already used for a different entry', 'CAMPAIGN_ENTRY_REQUEST_REUSED', 409);
  }
}

export async function recordCampaignOperation(company, id, actor, key, input = {}) {
  const companyId = objectId(company, 'company identifier');
  const campaignId = objectId(id, 'Campaign identifier');
  const by = objectId(actor, 'operator identifier');
  const idempotencyKey = text(key, 'Entry request key', 120, true);
  const campaign = await getCampaign(companyId, campaignId);
  const identity = { companyId, campaignId, idempotencyKey };
  const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const existing = await CampaignOperationEntry.findOne(identity).select('+requestHash').lean();
  if (existing) {
    sameRequest(existing, requestHash);
    return { companyId, campaignId, entryId: existing._id };
  }
  const fields = await entryFields(companyId, campaign, input);
  const _id = new mongoose.Types.ObjectId();
  let entryId;
  try {
    entryId = await withCampaignLock(companyId, campaignId, false, async (locked, session) => {
      const previous = await CampaignOperationEntry.findOne(identity).select('+requestHash').session(session).lean();
      if (previous) {
        sameRequest(previous, requestHash);
        return previous._id;
      }
      entryTime(fields.at.toISOString(), locked, { mixing: fields.type === 'MIX' });
      const campaignEntries = { companyId, campaignId, active: true };
      const closing = await CampaignOperationEntry.findOne({
        ...campaignEntries, type: 'METER', meterRole: 'END',
      }).select('at').session(session).lean();
      if (closing && fields.at > closing.at) {
        throw fail('This event is after the recorded furnace shutdown', 'CAMPAIGN_ENTRY_AFTER_SHUTDOWN', 409);
      }
      if (fields.meterRole === 'END' && await CampaignOperationEntry.exists({
        ...campaignEntries, at: { $gt: fields.at },
      }).session(session)) {
        throw fail('The closing reading is before a recorded production event', 'FURNACE_END_BEFORE_EVENT', 409);
      }
      const entry = { _id, ...identity, by, requestHash, ...fields };
      if (entry.type === 'MIX') {
        entry.batchNo ||= `MIX-${_id.toString().toUpperCase()}`;
        Object.assign(entry, await issueMixingMaterials(entry, session));
      }
      if (isTimeline(fields.type)) {
        const timeline = await CampaignOperationEntry.find({
          companyId, campaignId, active: true, type: timelineType(fields.type),
        }).session(session).sort({ at: 1, _id: 1 }).lean();
        timeline.push(entry);
        timeline.sort((left, right) => left.at - right.at || String(left._id).localeCompare(String(right._id)));
        validateTimeline(timeline);
      }
      if (entry.outputWarehouseId) await receiveCampaignOutput(entry, session);
      await CampaignOperationEntry.create([entry], { session });
      return _id;
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const previous = await CampaignOperationEntry.findOne(identity).select('+requestHash').lean();
    if (!previous) throw fail('This mix batch or output reference is already recorded', 'DUPLICATE_CAMPAIGN_ENTRY', 409);
    sameRequest(previous, requestHash);
    entryId = previous._id;
  }
  return { companyId, campaignId, entryId };
}

export async function addCampaignOperation(company, id, actor, key, input = {}, options) {
  const { companyId, campaignId } = await recordCampaignOperation(company, id, actor, key, input);
  return getCampaignOperations(companyId, campaignId, options);
}

export async function voidCampaignOperation(company, id, entryId, actor, input = {}) {
  const companyId = objectId(company, 'company identifier');
  const campaignId = objectId(id, 'Campaign identifier');
  const _id = objectId(entryId, 'entry identifier');
  const voidedBy = objectId(actor, 'operator identifier');
  const voidReason = text(input.reason, 'Reason for voiding the entry', 500, true);
  await getCampaign(companyId, campaignId);
  await withCampaignLock(companyId, campaignId, true, async (_campaign, session) => {
    const entry = await CampaignOperationEntry.findOne({ companyId, campaignId, _id }).session(session).lean();
    if (!entry) throw fail('Production entry not found', 'CAMPAIGN_ENTRY_NOT_FOUND', 404);
    if (!entry.active) return;
    if (entry.outputInventoryTransactionId) {
      throw fail('This output has a posted stock receipt and requires an inventory correction', 'POSTED_OUTPUT_CANNOT_BE_VOIDED', 409);
    }
    if (entry.type === 'MIX' && entry.feed) {
      throw fail('This batch is linked to a recorded furnace feed and cannot be voided here', 'FED_BATCH_CANNOT_BE_VOIDED', 409);
    }
    const voidFields = { active: false, voidedAt: new Date(), voidedBy, voidReason };
    if (entry.type === 'MIX' && entry.inventoryTransactionId) {
      const reversal = await reverseMixingMaterialIssueInSession(companyId, voidedBy, {
        idempotencyKey: `reverse-mixing-materials:${_id}`,
        referenceId: String(_id),
        issueTransactionId: entry.inventoryTransactionId,
        reason: voidReason,
        note: `Stock restored when ${entry.batchNo} was voided`,
      }, session);
      voidFields.inventoryReversalTransactionId = reversal._id;
      voidFields.inventoryReversalTransactionNo = reversal.transactionNo;
    }
    if (isTimeline(entry.type)) {
      const timeline = await CampaignOperationEntry.find({
        companyId, campaignId, _id: { $ne: _id }, active: true, type: timelineType(entry.type),
      }).session(session).sort({ at: 1, _id: 1 }).lean();
      validateTimeline(timeline);
    }
    await CampaignOperationEntry.updateOne({ companyId, campaignId, _id }, {
      $set: voidFields,
    }, { session });
  });
  return getCampaignOperations(companyId, campaignId);
}

export async function includeCampaignOperation(company, id, entryId, actor, input = {}) {
  const companyId = objectId(company, 'company identifier');
  const campaignId = objectId(id, 'Campaign identifier');
  const _id = objectId(entryId, 'entry identifier');
  const reconciledBy = objectId(actor, 'manager identifier');
  const reconcileReason = text(input.reason, 'Reason this output is separate from machine output', 500, true);
  const state = await getCampaignOperations(companyId, campaignId);
  if (!['RUNNING', 'COMPLETED'].includes(state.campaign.status)) {
    throw fail('Review is available once the Campaign starts', 'CAMPAIGN_NOT_RUNNING', 409);
  }
  const candidate = state.summary.withheldManualOutputs.find(row => idOf(row.entryId) === String(_id));
  const existing = state.entries.find(row => idOf(row) === String(_id));
  if (existing?.active && existing.reconciledAt && !candidate) return state;
  if (candidate?.reason !== 'POSSIBLE_DUPLICATE') {
    throw fail('Only an active output awaiting manual review can be included', 'OUTPUT_REVIEW_NOT_AVAILABLE', 409);
  }
  const result = await CampaignOperationEntry.updateOne({
    companyId, campaignId, _id, active: true, type: 'OUTPUT', reconciledAt: { $exists: false },
  }, { $set: { reconciledAt: new Date(), reconciledBy, reconcileReason } });
  if (!result.modifiedCount) throw fail('This entry changed. Reload before reviewing it.', 'OUTPUT_REVIEW_STALE', 409);
  return getCampaignOperations(companyId, campaignId);
}
