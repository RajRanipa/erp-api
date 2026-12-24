import mongoose from 'mongoose';
import ItemMaster from '../models/ItemMaster.js';
import ItemPackingOption from '../models/ItemPackingOption.js';
import ManufacturingRecipe, { effectiveRecipeFilter } from '../models/ManufacturingRecipe.js';
import '../models/ItemFamily.js';
import '../models/ItemClass.js';
import { AppError } from '../utils/errorHandler.js';
import { listItemMasters } from './itemMasterService.js';

// Only old saved options and clients submit these fixed numeric choices.
// New configurations use the ID of the selected Item Master material.
const legacyChoices = new Map([
  [10, { label: 'Plastic bag only', family: 'PLASTIC_BAG' }],
  [21, { label: 'Plain box', family: 'BOX', brand: 'plain' }],
  [22, { label: 'Branded box', family: 'BOX', brand: 'branded' }],
  [31, { label: 'Plain woven bag', family: 'WOVEN_BAG', brand: 'plain' }],
  [32, { label: 'Branded woven bag', family: 'WOVEN_BAG', brand: 'branded' }],
]);
const materialFields = 'sku name familyId itemClassId status capabilities baseUom attributes';
const fail = (message, code, statusCode = 400) => new AppError(message, { statusCode, code });
const stale = () => fail('The packing option changed. Reload the item and review its current revision.', 'PACKING_OPTION_STALE', 409);

function integer(value, min, name) {
  if ((typeof value !== 'string' && typeof value !== 'number') || String(value).trim() === ''
    || !Number.isSafeInteger(Number(value)) || Number(value) < min) {
    throw fail(name + ' must be a whole number of at least ' + min, 'INVALID_PACKING_OPTION');
  }
  return Number(value);
}

function requireId(value, name) {
  if (!mongoose.isObjectIdOrHexString(value)) throw fail('Invalid ' + name, 'INVALID_PACKING_OPTION');
  return value;
}

const idOf = value => value?._id || value || null;
const sameId = (a, b) => String(idOf(a)) === String(idOf(b));
const selectedMaterial = row => row?.packingItemId || row?.outerItemId || null;
const isBase = row => row.baseOnly ?? row.choiceCode === 10;
export const isSingleBasePacking = row => isBase(row) && row.unitsPerPack === 1;

function classifications(companyId) {
  return ['familyId', 'itemClassId'].map(path => ({ path, select: 'code', match: { companyId }, ordered: true }));
}

function itemQuery(companyId, itemId, session, lock = false) {
  const filter = { companyId, _id: requireId(itemId, 'item ID') };
  // Serialize option additions and revisions for one finished SKU. This also
  // prevents a new SKU mapping from racing an edit to a pre-index legacy row.
  const query = lock
    ? ItemMaster.findOneAndUpdate(filter, { $inc: { packingWriteVersion: 1 } }, { timestamps: false })
    : ItemMaster.findOne(filter);
  return query.select(materialFields).populate(classifications(companyId)).session(session || null).lean();
}

async function packingOutput(companyId, itemId, session, lock = false) {
  const item = await itemQuery(companyId, itemId, session, lock);
  if (!item) throw fail('Item was not found', 'ITEM_MASTER_NOT_FOUND', 404);
  if (!item.capabilities?.inventory || !item.capabilities.manufacturable
    || (item.itemClassId?.code !== 'FINISHED_GOOD' && item.familyId?.code !== 'MODULE_STRIP')) {
    throw fail('Packing options require a manufactured finished good or Module Strip item', 'PACKING_OUTPUT_INELIGIBLE', 409);
  }
  return item;
}

function stockMaterial(material) {
  return material?.status === 'active' && material.itemClassId?.code === 'PACKAGING'
    && material.capabilities?.inventory === true && material.capabilities?.consumable === true
    && material.baseUom === 'nos';
}

function activePackagingItem(material) {
  return material?.status === 'active' && material.itemClassId?.code === 'PACKAGING' && Boolean(material.familyId);
}

function present(option, material) {
  const baseOnly = isBase(option);
  const inheritsBomBag = baseOnly && !selectedMaterial(option);
  const roleMatchesMaterial = !baseOnly || material?.familyId?.code === 'PLASTIC_BAG';
  const legacy = legacyChoices.get(option.choiceCode);
  const label = material?.name ? [material.name, material.sku].filter(Boolean).join(' · ')
    : inheritsBomBag ? legacyChoices.get(10).label : legacy?.label || 'Unavailable packaging item';
  const { history, ...fields } = option;
  return { ...fields, baseOnly, label,
    packingItemId: material || null, outerItemId: baseOnly ? null : material || null,
    materialFamily: material?.familyId?.code || legacy?.family || null,
    brandType: material?.attributes?.find(attribute => attribute.code === 'brand_type')?.normalizedValue || null,
    materialAvailable: inheritsBomBag || (stockMaterial(material) && roleMatchesMaterial),
    selectable: !baseOnly && activePackagingItem(material),
  };
}

async function bomMaterialIds(companyId, itemId, session) {
  const bom = await ManufacturingRecipe.findOne(effectiveRecipeFilter(companyId, itemId))
    .select('components.itemId packingRule.enabled packingRule.packItemId').session(session || null).lean();
  const ids = (bom?.components || []).map(component => component.itemId);
  if (bom?.packingRule?.enabled && bom.packingRule.packItemId) ids.push(bom.packingRule.packItemId);
  return ids;
}

async function withMaterials(companyId, rows, session) {
  const ids = [...new Set(rows.map(selectedMaterial).filter(Boolean).map(String))];
  const materials = ids.length ? await ItemMaster.find({ companyId, _id: { $in: ids } })
    .select(materialFields).populate(classifications(companyId)).session(session || null).lean() : [];
  const byId = new Map(materials.map(material => [String(material._id), material]));
  return rows.map(row => present(row, byId.get(String(selectedMaterial(row)))));
}

export async function salesPackingOptions(companyId, itemIds, session) {
  const rows = await ItemPackingOption.find({ companyId, itemId: { $in: itemIds } })
    .session(session || null).sort({ choiceCode: 1, unitsPerPack: 1 }).lean();
  const byItem = new Map();
  for (const option of await withMaterials(companyId, rows, session)) {
    const key = String(option.itemId);
    if (!byItem.has(key)) byItem.set(key, []);
    if (option.active && option.materialAvailable) {
      const { _id, revision, choiceCode, label, unitsPerPack, baseOnly } = option;
      byItem.get(key).push({ _id, revision, choiceCode, label, unitsPerPack, baseOnly, packingItemId: idOf(option.packingItemId) });
    }
  }
  return byItem;
}

export async function gatewayPackingSelection(companyId, itemId, choiceCode, unitsPerPack) {
  const row = await ItemPackingOption.findOne({ companyId, itemId, choiceCode, unitsPerPack, active: true }).lean();
  if (row) {
    const [option] = await withMaterials(companyId, [row]);
    if (option.materialAvailable) {
      return { status: 'MATCHED', itemId, packingOptionId: row._id, revision: row.revision,
        packingItemId: idOf(option.packingItemId), baseOnly: option.baseOnly };
    }
  }
  return { status: 'REVIEW_REQUIRED', itemId };
}

export function approvedPackingKey(optionId, revision) {
  return `OPT-${optionId}-${revision}`.toUpperCase();
}

export function dispatchPackingFilter(line) {
  const key = approvedPackingKey(line.packingOptionId, line.packingOptionRevision);
  if (isSingleBasePacking(line)) {
    const receipt = {
      sourceType: { $in: ['MANUAL_RECEIPT', 'PROD_GATEWAY'] }, processStatus: 'PACKED',
      packingLabel: 'Plastic Bag', packingKey: /^PACK-[A-F0-9]{20}$/, 'packagingComponents.0': { $exists: true },
    };
    if (line.packingItemId) receipt.packagingComponents = { $elemMatch: { itemId: idOf(line.packingItemId), quantity: 1 } };
    return { $or: [{ packingKey: key }, receipt] };
  }
  return { packingKey: key };
}

export async function listPackingOptions(companyId, itemId) {
  await packingOutput(companyId, itemId);
  const rows = await ItemPackingOption.find({ companyId, itemId }).sort({ choiceCode: 1, unitsPerPack: 1 }).lean();
  if (!rows.length) return { options: [] };
  const [options, components] = await Promise.all([withMaterials(companyId, rows), bomMaterialIds(companyId, itemId)]);
  const used = new Set(components.map(String));
  return { options: options.map(option => ({ ...option,
    selectable: option.selectable && !used.has(String(idOf(option.packingItemId))),
  })) };
}

export async function listPackingMaterials(companyId, itemId, { search, limit, cursor } = {}) {
  await packingOutput(companyId, itemId);
  const components = await bomMaterialIds(companyId, itemId);
  return listItemMasters(companyId, { search, limit, cursor, view: 'picker', searchMode: 'picker',
    itemClassCode: 'PACKAGING', status: 'active' }, { _id: { $nin: components } });
}

function legacyInput(input) {
  if (input.optionId || input.packingItemId) return null;
  const code = integer(input.choiceCode, 1, 'Packing choice');
  if (!legacyChoices.has(code)) throw fail('Select an Item Master packaging item', 'INVALID_PACKING_OPTION');
  return code;
}

function newChoiceCode(rows, packingItemId, unitsPerPack) {
  const existing = rows.find(row => row.choiceCode >= 100 && sameId(selectedMaterial(row), packingItemId));
  if (existing && !rows.some(row => row.choiceCode === existing.choiceCode && row.unitsPerPack === unitsPerPack)) {
    return existing.choiceCode;
  }
  return rows.reduce((max, row) => Math.max(max, row.choiceCode), 99) + 1;
}

export async function savePackingOption(companyId, actorId, itemId, input = {}) {
  const unitsPerPack = integer(input.unitsPerPack, 1, 'Units per pack');
  const revision = integer(input.expectedRevision, 0, 'Expected revision');
  const { active } = input;
  if (typeof active !== 'boolean') throw fail('Active must be true or false', 'INVALID_PACKING_OPTION');
  if (input.optionId != null) requireId(input.optionId, 'packing option');
  if (input.packingItemId != null) requireId(input.packingItemId, 'packaging item');
  const legacyCode = legacyInput(input);
  return ItemPackingOption.db.transaction(async session => {
    const output = await packingOutput(companyId, itemId, session, true);
    const rows = await ItemPackingOption.find({ companyId, itemId }).session(session).lean();
    const sameCapacity = rows.filter(row => row.unitsPerPack === unitsPerPack);
    let current;
    if (input.optionId) {
      current = sameCapacity.find(row => sameId(row._id, input.optionId));
      if (!current) throw stale();
    } else if (legacyCode) {
      current = sameCapacity.find(row => row.choiceCode === legacyCode);
    } else {
      current = sameCapacity.find(row => sameId(selectedMaterial(row), input.packingItemId));
    }
    const materialId = legacyCode ? input.outerItemId || null : input.packingItemId || selectedMaterial(current);
    const material = materialId ? await itemQuery(companyId, materialId, session, true) : null;
    // New choices are additional packaging. Retiring a historical base option preserves its meaning.
    const baseOnly = !active && current && isBase(current);
    const inBom = materialId && (await bomMaterialIds(companyId, itemId, session)).some(id => sameId(id, materialId));
    if (active) {
      if (['blocked', 'archived'].includes(output.status)) {
        throw fail('A blocked or archived product cannot enable a packing option', 'PACKING_OUTPUT_INELIGIBLE', 409);
      }
      if (materialId && !activePackagingItem(material)) {
        throw fail('Select an active packaging item from Item Master.', 'PACKING_MATERIAL_MISMATCH', 409);
      }
      if (legacyCode === 10 && materialId) throw fail('Plastic bag only uses the inner bag from the BOM', 'UNEXPECTED_OUTER_PACKAGING');
      if (legacyCode && legacyCode !== 10) {
        const legacy = legacyChoices.get(legacyCode);
        const brand = material?.attributes?.find(attribute => attribute.code === 'brand_type')?.normalizedValue;
        if (material?.familyId?.code !== legacy.family || brand !== legacy.brand) {
          throw fail('Select a packaging item matching ' + legacy.label, 'PACKING_MATERIAL_MISMATCH', 409);
        }
      }
      if (!materialId || (current && isBase(current) && !input.packingItemId)) {
        throw fail('Select a packaging item from Item Master', 'INVALID_PACKING_OPTION');
      }
      if (inBom) throw fail('This packaging item is already included in the product BOM.',
        'PACKING_MATERIAL_IN_BOM', 409);
    } else if (!current || !sameId(materialId, selectedMaterial(current))) {
      throw fail('Disable an existing option with its current packaging item', 'INVALID_PACKING_OPTION');
    }

    if (sameCapacity.some(row => !sameId(row._id, current?._id) && sameId(selectedMaterial(row), materialId))) {
      throw fail('This packaging SKU and capacity already have an option for this product.', 'PACKING_OPTION_DUPLICATE', 409);
    }
    const response = row => {
      const option = present(row, material);
      return { ...option, selectable: option.selectable && !inBom };
    };
    if (current && sameId(selectedMaterial(current), materialId) && current.active === active && isBase(current) === baseOnly
      && (revision === current.revision || revision + 1 === current.revision)) return response(current);
    if (current ? current.revision !== revision : revision !== 0) throw stale();

    const changes = { packingItemId: materialId, outerItemId: baseOnly ? null : materialId, baseOnly, active, updatedBy: actorId };
    if (!current) {
      const choiceCode = legacyCode || newChoiceCode(rows, materialId, unitsPerPack);
      const [created] = await ItemPackingOption.create([{ companyId, itemId, unitsPerPack, choiceCode, ...changes }], { session });
      return response(created.toObject());
    }
    const previous = { revision, packingItemId: selectedMaterial(current), outerItemId: current.outerItemId,
      baseOnly: isBase(current), active: current.active, updatedBy: current.updatedBy, updatedAt: current.updatedAt };
    const saved = await ItemPackingOption.findOneAndUpdate({ companyId, _id: current._id, revision }, {
      $set: changes, $inc: { revision: 1 }, $push: { history: previous },
    }, { session, new: true }).lean();
    if (!saved) throw stale();
    return response(saved);
  });
}

export async function resolvePackingOption(companyId, itemId, optionId, revision, session) {
  const row = await ItemPackingOption.findOne({
    companyId, itemId: requireId(itemId, 'finished item'), _id: requireId(optionId, 'packing option ID'),
    revision: integer(revision, 1, 'Packing option revision'), active: true,
  }).session(session || null).lean();
  if (!row) throw stale();
  const item = await packingOutput(companyId, itemId, session);
  if (item.status !== 'active') throw fail('An active finished item is required', 'PACKING_OUTPUT_INELIGIBLE', 409);
  const materialId = selectedMaterial(row);
  const material = materialId ? await itemQuery(companyId, materialId, session) : null;
  const option = present(row, material);
  if (!option.materialAvailable) throw fail('Check the selected packaging SKU, its current family, active status and inventory consumption in nos before posting.',
    'PACKING_MATERIAL_MISMATCH', 409);
  return { ...option, packingItemId: materialId, outerItemId: option.baseOnly ? null : materialId };
}
