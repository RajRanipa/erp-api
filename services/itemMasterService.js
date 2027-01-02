import crypto from 'crypto';
import mongoose from 'mongoose';
import ItemAttributeDefinition from '../models/ItemAttributeDefinition.js';
import ItemClass from '../models/ItemClass.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster, { ITEM_MASTER_STATUSES } from '../models/ItemMaster.js';
import CampaignOperationEntry from '../models/CampaignOperationEntry.js';
import InventoryBalance from '../models/InventoryBalance.js';
import InventoryCostBalance from '../models/InventoryCostBalance.js';
import InventoryLot from '../models/InventoryLot.js';
import InventorySerial from '../models/InventorySerial.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ManufacturingRecipe from '../models/ManufacturingRecipe.js';
import ItemPackingOption from '../models/ItemPackingOption.js';
import ProductionOrder from '../models/ProductionOrder.js';
import SalesOrder from '../models/SalesOrder.js';
import DispatchOrder from '../models/DispatchOrder.js';
import SalesVoucher from '../models/SalesVoucher.js';
import PurchaseOrder from '../models/PurchaseOrder.js';
import GoodsReceipt from '../models/GoodsReceipt.js';
import PurchaseInvoice from '../models/PurchaseInvoice.js';
import PurchaseReturn from '../models/PurchaseReturn.js';
import { AppError } from '../utils/errorHandler.js';
import { formatDisplayName, formatShotName, formatUserForDisplay } from '../utils/displayName.js';
import {
  buildFinishedGoodsSku, finishedGoodsSpecWidths, finishedGoodsTemperature,
  usesFinishedGoodsSku, validateFinishedGoodsSkuNumber,
} from './finishedGoodsSku.js';
import { buildPackagingSku, isPackagingDimension, isPackagingSkuField, packagingDimensionValue, usesPackagingSku } from './packagingSku.js';

const EDITABLE_STATUSES = new Set(['draft', 'returned']);
const DIMENSION_CODES = new Set(['length', 'width', 'thickness']);
const STATUS_TRANSITIONS = Object.freeze({
  draft: ['in_review', 'archived'],
  in_review: ['approved', 'returned', 'archived'],
  returned: ['in_review', 'archived'],
  approved: ['active', 'archived'],
  active: ['blocked', 'archived'],
  blocked: ['active', 'archived'],
  archived: [],
});

const itemSetupCache = new Map();
const MAX_SETUP_CACHE_COMPANIES = 128;
const itemSetupCacheTtlMs = () => Math.min(
  Math.max(Number(process.env.ITEM_SETUP_CACHE_TTL_MS || 60000), 0),
  300000,
);

export function invalidateItemSetupCache(companyId) {
  if (companyId) itemSetupCache.delete(String(companyId));
  else itemSetupCache.clear();
}

const fail = (message, statusCode = 400, code = 'ITEM_MASTER_ERROR', details = null) =>
  new AppError(message, { statusCode, code, details });

export const isPermanentlyDeletableItemStatus = status => status !== 'active';

const normalizeWhitespace = value =>
  String(value ?? '').replace(/\s+/g, ' ').trim();

export const normalizeMasterCode = value =>
  normalizeWhitespace(value)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

export const normalizeAttributeCode = value =>
  normalizeWhitespace(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

const normalizeTextValue = value => normalizeWhitespace(value).toLowerCase();

const searchPrefixes = values => {
  const prefixes = new Set();
  for (const value of values) {
    const words = normalizeTextValue(value).split(/[^a-z0-9°]+/).filter(Boolean);
    for (const word of words) {
      const max = Math.min(word.length, 24);
      for (let length = 1; length <= max; length += 1) {
        prefixes.add(word.slice(0, length));
      }
    }
  }
  return [...prefixes].slice(0, 400);
};

const valueFromInput = (values, code) => {
  if (Array.isArray(values)) {
    const row = values.find(value =>
      normalizeAttributeCode(value?.code || value?.key) === code
    );
    return row?.value ?? row?.normalizedValue ?? null;
  }
  return values?.[code] ?? null;
};

const isDimensionDefinition = definition => definition.dataType === 'number' && DIMENSION_CODES.has(definition.code);

function attributeValidation(definition, family) {
  if (usesPackagingSku(family) && isPackagingDimension(family.code, definition.code)) {
    return { ...definition.validation, min: family.code === 'BOX' ? 0 : definition.validation?.min, precision: null };
  }
  if (!isDimensionDefinition(definition)) return definition.validation;
  const validation = definition.validation || {};
  return { ...validation, min: Math.max(1, Math.ceil(validation.min ?? 1)), precision: 0 };
}

function dimensionNumber(rawValue) {
  if (typeof rawValue === 'number') return rawValue;
  if (typeof rawValue !== 'string') return NaN;
  const text = rawValue.trim();
  return /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(text) ? Number(text) : NaN;
}

function hasWholeDimension(rawValue, value) {
  if (!Number.isSafeInteger(value) || value < 1) return false;
  if (typeof rawValue !== 'string') return true;

  // Check the input digits as well so Number() cannot round a fractional string into a whole value.
  const [mantissa, exponent = '0'] = rawValue.trim().toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.replace(/^[-+]/, '').split('.');
  const decimalPlaces = fraction.length - Number(exponent);
  return decimalPlaces <= 0 || !/[1-9]/.test((whole + fraction).slice(-decimalPlaces));
}

function normalizeDimension(definition, rawValue, structuredSku, saved) {
  const value = dimensionNumber(rawValue);
  const previous = saved?.valueNumber ?? dimensionNumber(saved?.normalizedValue);
  if (value > 0 && Number.isFinite(value) && !Number.isInteger(value) && value === previous) {
    // Preserve an unchanged legacy dimension and its identity when editing other fields.
    return { valueNumber: value, normalizedValue: saved.normalizedValue, displayValue: saved.displayValue };
  }
  if (!hasWholeDimension(rawValue, value)) {
    throw fail(`${definition.label} must be a whole millimetre value of 1 or more.`, 400,
      structuredSku ? 'INVALID_FINISHED_GOOD_SKU_SPEC' : 'INVALID_ATTRIBUTE', { field: definition.code });
  }
  if (structuredSku) validateFinishedGoodsSkuNumber(definition.code, value);
  return normalizeTypedValue({ ...definition, validation: attributeValidation(definition) }, value);
}

function normalizeTypedValue(definition, rawValue) {
  const { dataType, validation = {} } = definition;
  if (rawValue === null || rawValue === undefined || rawValue === '') return null;

  if (dataType === 'number') {
    let value = Number(rawValue);
    if (!Number.isFinite(value)) {
      throw fail(`${definition.label} must be a valid number`, 400, 'INVALID_ATTRIBUTE', {
        field: definition.code,
      });
    }
    if (validation.min !== null && validation.min !== undefined && value < validation.min) {
      throw fail(`${definition.label} must be at least ${validation.min}`, 400, 'INVALID_ATTRIBUTE');
    }
    if (validation.max !== null && validation.max !== undefined && value > validation.max) {
      throw fail(`${definition.label} must not exceed ${validation.max}`, 400, 'INVALID_ATTRIBUTE');
    }
    if (Number.isInteger(validation.precision)) {
      value = Number(value.toFixed(validation.precision));
    }
    return {
      valueNumber: value,
      normalizedValue: String(value),
      displayValue: `${value}${definition.unit ? ` ${definition.unit}` : ''}`,
    };
  }

  if (dataType === 'boolean') {
    const value = typeof rawValue === 'boolean'
      ? rawValue
      : ['true', '1', 'yes'].includes(String(rawValue).trim().toLowerCase());
    return {
      valueBoolean: value,
      normalizedValue: value ? 'true' : 'false',
      displayValue: value ? 'Yes' : 'No',
    };
  }

  if (dataType === 'date') {
    const value = new Date(rawValue);
    if (Number.isNaN(value.getTime())) {
      throw fail(`${definition.label} must be a valid date`, 400, 'INVALID_ATTRIBUTE');
    }
    return {
      valueDate: value,
      normalizedValue: value.toISOString(),
      displayValue: value.toISOString().slice(0, 10),
    };
  }

  if (dataType === 'reference') {
    if (!mongoose.isValidObjectId(rawValue)) {
      throw fail(`${definition.label} must reference a valid record`, 400, 'INVALID_ATTRIBUTE');
    }
    return {
      valueRef: new mongoose.Types.ObjectId(rawValue),
      normalizedValue: String(rawValue),
      displayValue: String(rawValue),
    };
  }

  const value = normalizeWhitespace(rawValue);
  if (!value) return null;
  if (validation.maxLength && value.length > validation.maxLength) {
    throw fail(`${definition.label} is too long`, 400, 'INVALID_ATTRIBUTE');
  }
  if (validation.pattern) {
    let pattern;
    try {
      pattern = new RegExp(validation.pattern);
    } catch {
      throw fail(
        `${definition.label} has an invalid configured validation pattern`,
        500,
        'INVALID_ATTRIBUTE_CONFIGURATION',
      );
    }
    if (!pattern.test(value)) {
      throw fail(`${definition.label} has an invalid value`, 400, 'INVALID_ATTRIBUTE');
    }
  }

  if (dataType === 'select') {
    const option = (definition.allowedValues || []).find(candidate =>
      candidate.active !== false &&
      normalizeTextValue(candidate.value) === normalizeTextValue(value)
    );
    if (!option) {
      throw fail(`${definition.label} must use an allowed value`, 400, 'INVALID_ATTRIBUTE', {
        field: definition.code,
      });
    }
    return {
      valueString: option.value,
      normalizedValue: normalizeTextValue(option.value),
      displayValue: option.label,
    };
  }

  return {
    valueString: value,
    normalizedValue: normalizeTextValue(value),
    displayValue: value,
  };
}

async function loadFamily(companyId, familyId) {
  if (!mongoose.isValidObjectId(familyId)) {
    throw fail('A valid Item Family is required', 400, 'INVALID_ITEM_FAMILY');
  }
  const family = await ItemFamily.findOne({
    _id: familyId,
    companyId,
    status: 'active',
  })
    .populate('itemClassId')
    .populate('attributeRules.attributeId')
    .lean();
  if (!family) throw fail('Item Family was not found or is not active', 404, 'ITEM_FAMILY_NOT_FOUND');
  if (!family.itemClassId || family.itemClassId.status !== 'active') {
    throw fail('Item Family has no active Item Class', 409, 'ITEM_CLASS_INACTIVE');
  }
  return family;
}

export function normalizeItemAttributes(family, suppliedValues = {}, savedDimensions = new Map(), { allowLegacyPacking = false } = {}) {
  const attributes = [];
  const identity = [];
  const structuredSku = usesFinishedGoodsSku(family);
  const packagingSku = usesPackagingSku(family);
  if (structuredSku) {
    const configured = new Set(family.attributeRules?.map(rule => rule.attributeId?.code));
    for (const field of Object.keys(finishedGoodsSpecWidths)) {
      const value = valueFromInput(suppliedValues, field);
      if (!configured.has(field) && value !== null && value !== '') {
        throw fail(`The selected family does not use ${field} as a specification. Configure it in Item Master setup first.`,
          400, 'INVALID_FINISHED_GOOD_SKU_SPEC', { field });
      }
    }
  }

  for (const rule of [...(family.attributeRules || [])].sort(
    (left, right) => left.displayOrder - right.displayOrder
  )) {
    const definition = rule.attributeId;
    if (!definition || definition.status !== 'active') {
      throw fail('Item Family contains an inactive attribute definition', 409, 'FAMILY_CONFIGURATION_INVALID');
    }
    const rawValue = valueFromInput(suppliedValues, definition.code) ?? rule.defaultValue;
    const specified = rawValue !== null && rawValue !== undefined && rawValue !== '';
    let typed;
    const savedWovenMillimetres = allowLegacyPacking && family.code === 'WOVEN_BAG' && ['width', 'length'].includes(definition.code);
    if (specified && packagingSku && (isPackagingDimension(family.code, definition.code) || savedWovenMillimetres)) {
      const canonical = packagingDimensionValue(definition.code, rawValue);
      const validation = savedWovenMillimetres ? { ...definition.validation, precision: null } : attributeValidation(definition, family);
      typed = normalizeTypedValue({ ...definition, validation }, canonical);
      typed.normalizedValue = canonical;
      typed.displayValue = `${canonical} ${definition.unit}`;
    } else if (specified && isDimensionDefinition(definition)) {
      typed = normalizeDimension(definition, rawValue, structuredSku, savedDimensions.get(definition.code));
    } else if (structuredSku && specified && definition.code === 'classification_temperature' && definition.dataType === 'select') {
      const temperature = String(finishedGoodsTemperature(rawValue));
      typed = { valueString: temperature, normalizedValue: temperature, displayValue: `${temperature} °C` };
    } else {
      if (structuredSku && Object.hasOwn(finishedGoodsSpecWidths, definition.code)) {
        validateFinishedGoodsSkuNumber(definition.code, rawValue);
      }
      typed = normalizeTypedValue(definition, rawValue);
    }
    if (!typed) {
      if (rule.required && !(allowLegacyPacking && packagingSku && isPackagingSkuField(family.code, definition.code))) {
        throw fail(`${definition.label} is required`, 400, 'REQUIRED_ATTRIBUTE_MISSING', {
          field: definition.code,
        });
      }
      continue;
    }
    const row = {
      attributeId: definition._id,
      code: definition.code,
      dataType: definition.dataType,
      unit: definition.unit || null,
      ...typed,
    };
    attributes.push(row);
    if (rule.identity) identity.push(`${definition.code}=${typed.normalizedValue}`);
  }

  if (!identity.length) identity.push('family-default');
  return {
    attributes,
    fingerprint: identity.sort().join('|'),
  };
}

const generatedSku = (family, fingerprint) => {
  const digest = crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 10).toUpperCase();
  return `${normalizeMasterCode(family.skuPrefix || family.code)}-${digest}`;
};

export function itemSearchFields(sku, name, familyName, attributes) {
  const searchValues = [sku, name, familyName,
    ...attributes.flatMap(attribute => [attribute.displayValue, attribute.normalizedValue])];
  return { searchText: searchValues.join(' ').toLowerCase(), searchTokens: searchPrefixes(searchValues) };
}

function itemIdentityFields(family, { sku, name, attributes, fingerprint }) {
  return {
    familyId: family._id,
    itemClassId: family.itemClassId._id,
    sku,
    name,
    attributes,
    attributeFingerprint: fingerprint,
    ...itemSearchFields(sku, name, family.name, attributes),
    baseUom: family.uomPolicy.baseUom,
    catchUom: family.uomPolicy.catchUom || null,
    catchMode: family.uomPolicy.catchMode || 'NONE',
    nominalFactor: family.uomPolicy.nominalFactor ?? null,
    trackingPolicy: family.trackingPolicy,
    capabilities: family.capabilities,
  };
}

function itemSku(family, attributes, fingerprint, suppliedSku, existingItem = null) {
  const packaging = usesPackagingSku(family);
  if (!packaging && !usesFinishedGoodsSku(family)) {
    return existingItem && (suppliedSku === undefined || suppliedSku === existingItem.sku) ? existingItem.sku
      : normalizeMasterCode(suppliedSku) || (existingItem ? '' : generatedSku(family, fingerprint));
  }
  // An edit to a legacy name or description should not change a SKU already in use.
  const unchangedIdentity = existingItem && String(existingItem.familyId) === String(family._id)
    && existingItem.attributeFingerprint === fingerprint;
  if (unchangedIdentity && (suppliedSku === undefined || suppliedSku === existingItem.sku)) return existingItem.sku;

  const specs = Object.fromEntries(attributes.map(attribute => [attribute.code, attribute.normalizedValue]));
  const sku = packaging ? buildPackagingSku(family.code, specs) : buildFinishedGoodsSku(family.code, specs);
  if (suppliedSku && suppliedSku !== existingItem?.sku && normalizeMasterCode(suppliedSku) !== sku) {
    throw fail(`The ${packaging ? 'packaging' : 'finished-good'} SKU for these specifications is ${sku}`, 400,
      packaging ? 'PACKAGING_SKU_MISMATCH' : 'FINISHED_GOOD_SKU_MISMATCH', { sku });
  }
  return sku;
}

async function populatedItemQuery(query) {
  const item = await query
    .populate('itemClassId', 'code name capabilities status')
    .populate('familyId', 'code name uomPolicy trackingPolicy capabilities status')
    .populate('attributes.attributeId', 'code label dataType unit')
    .populate('createdBy', 'fullName')
    .populate('updatedBy', 'fullName')
    .lean();
  if (!item) return item;
  return {
    ...item,
    name: formatShotName(formatDisplayName(item.name), item.familyId?.code),
    familyId: item.familyId?.code === 'SHORTS'
      ? { ...item.familyId, name: formatShotName(item.familyId.name, item.familyId.code) }
      : item.familyId,
    createdBy: formatUserForDisplay(item.createdBy),
    updatedBy: formatUserForDisplay(item.updatedBy),
  };
}

function formSchemaFromSetup({ familiesById, attributesById }, familyId) {
  const family = familiesById.get(String(familyId));
  if (!family) throw fail('Item Family was not found', 404, 'ITEM_FAMILY_NOT_FOUND');
  return {
    id: family._id,
    code: family.code,
    name: family.name,
    status: family.status,
    itemClass: family.itemClassId,
    capabilities: family.capabilities,
    uomPolicy: family.uomPolicy,
    trackingPolicy: family.trackingPolicy,
    structuredSku: usesFinishedGoodsSku(family) || usesPackagingSku(family),
    attributes: [...(family.attributeRules || [])]
      .sort((left, right) => left.displayOrder - right.displayOrder)
      .map(rule => {
        const definition = attributesById.get(String(rule.attributeId?._id || rule.attributeId));
        if (!definition) {
          throw fail(
            'Item Family contains an inactive attribute definition',
            409,
            'FAMILY_CONFIGURATION_INVALID',
          );
        }
        return {
          id: definition._id,
          code: definition.code,
          label: family.code === 'BOX' && definition.code === 'thickness' ? 'Height / Thickness' : definition.label,
          description: definition.description,
          dataType: definition.dataType,
          unit: definition.unit,
          referenceModel: definition.referenceModel,
          referenceFamilyCode: definition.referenceFamilyCode,
          allowedValues: definition.allowedValues,
          validation: attributeValidation(definition, family),
          required: rule.required,
          identity: rule.identity,
          searchable: rule.searchable,
          defaultValue: rule.defaultValue,
        };
      }).filter(attribute => family.code !== 'WOVEN_BAG' || !['width', 'length'].includes(attribute.code)),
  };
}

export async function familyFormSchema(companyId, familyId) {
  if (!mongoose.isValidObjectId(familyId)) {
    throw fail('A valid Item Family is required', 400, 'INVALID_ITEM_FAMILY');
  }
  return formSchemaFromSetup(await itemSetupContext(companyId), familyId);
}

export function prepareItemMasterPayload(companyId, actorId, family, input = {}, { preserveLegacySku = false } = {}) {
  const { attributes, fingerprint } = normalizeItemAttributes(family, input.attributes, undefined, { allowLegacyPacking: preserveLegacySku });
  const legacySku = preserveLegacySku && !usesFinishedGoodsSku(family) ? String(input.sku || '') : null;
  if (legacySku !== null && !/^[A-Z0-9][A-Z0-9_-]{0,99}$/.test(legacySku)) {
    throw fail('The saved legacy SKU is invalid', 400, 'INVALID_LEGACY_SKU');
  }
  const sku = legacySku ?? itemSku(family, attributes, fingerprint, input.sku);
  const name = formatDisplayName(normalizeWhitespace(input.name));
  if (!name) throw fail('Item name is required', 400, 'ITEM_NAME_REQUIRED');

  return {
    companyId,
    ...itemIdentityFields(family, { sku, name, attributes, fingerprint }),
    description: normalizeWhitespace(input.description),
    minimumStock: Number(input.minimumStock || 0),
    status: 'draft',
    statusHistory: [{ from: null, to: 'draft', reason: 'Item created', by: actorId }],
    createdBy: actorId,
    updatedBy: actorId,
  };
}

export async function createItemMaster(companyId, actorId, input = {}) {
  const family = await loadFamily(companyId, input.familyId);
  const payload = prepareItemMasterPayload(companyId, actorId, family, input);

  try {
    const created = await ItemMaster.create(payload);
    return populatedItemQuery(ItemMaster.findById(created._id));
  } catch (error) {
    if (error?.code === 11000) {
      if ((usesFinishedGoodsSku(family) || usesPackagingSku(family)) && error.keyPattern?.sku) {
        throw fail(`SKU ${payload.sku} already belongs to an Item. The format cannot distinguish two Items with the same encoded specifications.`,
          409, 'DUPLICATE_ITEM_MASTER', { sku: payload.sku });
      }
      throw fail(
        'An Item with this SKU or family specification identity already exists',
        409,
        'DUPLICATE_ITEM_MASTER',
        { key: error.keyPattern },
      );
    }
    throw error;
  }
}

export async function updateItemMaster(companyId, itemId, actorId, input = {}) {
  if (!mongoose.isValidObjectId(itemId)) throw fail('Invalid Item id', 400, 'INVALID_ITEM_ID');
  const item = await ItemMaster.findOne({ _id: itemId, companyId });
  if (!item) throw fail('Item was not found', 404, 'ITEM_MASTER_NOT_FOUND');
  if (!EDITABLE_STATUSES.has(item.status)) {
    throw fail(
      'Item identity can only be edited while Draft or Returned',
      409,
      'ITEM_MASTER_IDENTITY_LOCKED',
    );
  }

  const familyId = input.familyId || item.familyId;
  const family = await loadFamily(companyId, familyId);
  const suppliedAttributes = input.attributes ?? Object.fromEntries(
    item.attributes.map(attribute => [
      attribute.code,
      attribute.valueNumber
        ?? attribute.valueBoolean
        ?? attribute.valueDate
        ?? attribute.valueRef
        ?? attribute.valueString,
    ])
  );
  const savedDimensions = String(family._id) === String(item.familyId)
    ? new Map(item.attributes.filter(attribute => DIMENSION_CODES.has(attribute.code))
      .map(attribute => [attribute.code, attribute]))
    : undefined;
  const samePackagingFamily = usesPackagingSku(family) && String(family._id) === String(item.familyId);
  // Old woven bags stored length and width in mm. Keep those on unrelated edits, until an inch size is supplied.
  let values = suppliedAttributes;
  if (samePackagingFamily && family.code === 'WOVEN_BAG'
    && !valueFromInput(values, 'bag_width_in') && !valueFromInput(values, 'bag_length_in')) {
    const legacy = item.attributes.filter(row => row.code === 'width' || row.code === 'length');
    if (legacy.length) {
      values = Array.isArray(values) ? [...values, ...legacy] : {
        ...Object.fromEntries(legacy.map(row => [row.code, row.normalizedValue])), ...values,
      };
    }
  }
  const { attributes, fingerprint } = normalizeItemAttributes(family, values, savedDimensions, { allowLegacyPacking: samePackagingFamily });
  const name = input.name === undefined ? item.name : formatDisplayName(normalizeWhitespace(input.name));
  if (!name) throw fail('Item name is required', 400, 'ITEM_NAME_REQUIRED');
  const sku = itemSku(family, attributes, fingerprint, input.sku, item);
  if (!sku) throw fail('SKU is required', 400, 'ITEM_SKU_REQUIRED');

  const keepSavedPolicies = String(family._id) === String(item.familyId) ? {
    baseUom: item.baseUom, catchUom: item.catchUom, catchMode: item.catchMode,
    nominalFactor: item.nominalFactor, trackingPolicy: item.trackingPolicy, capabilities: item.capabilities,
  } : {};
  const identity = itemIdentityFields(family, { sku, name, attributes, fingerprint });
  // Do not update a legacy spelling when only the other Item Master fields were changed.
  if (input.name === undefined) delete identity.name;
  Object.assign(item, {
    ...identity,
    ...keepSavedPolicies,
    description: input.description === undefined
      ? item.description
      : normalizeWhitespace(input.description),
    minimumStock: input.minimumStock === undefined
      ? item.minimumStock
      : Number(input.minimumStock),
    updatedBy: actorId,
  });
  try {
    await item.save();
    return populatedItemQuery(ItemMaster.findById(item._id));
  } catch (error) {
    if (error?.code === 11000) {
      if ((usesFinishedGoodsSku(family) || usesPackagingSku(family)) && error.keyPattern?.sku) {
        throw fail(`SKU ${sku} already belongs to another Item. The format cannot distinguish two Items with the same encoded specifications.`,
          409, 'DUPLICATE_ITEM_MASTER', { sku });
      }
      throw fail('The updated Item duplicates an existing SKU or specification', 409, 'DUPLICATE_ITEM_MASTER');
    }
    throw error;
  }
}

export async function transitionItemMaster(companyId, itemId, actorId, to, reason = '') {
  if (!ITEM_MASTER_STATUSES.includes(to)) {
    throw fail('Invalid Item lifecycle status', 400, 'INVALID_ITEM_MASTER_STATUS');
  }
  const item = await ItemMaster.findOne({ _id: itemId, companyId });
  if (!item) throw fail('Item was not found', 404, 'ITEM_MASTER_NOT_FOUND');
  if (!(STATUS_TRANSITIONS[item.status] || []).includes(to)) {
    throw fail(
      `Invalid Item transition: ${item.status} → ${to}`,
      409,
      'INVALID_ITEM_MASTER_TRANSITION',
    );
  }
  const from = item.status;
  item.status = to;
  item.updatedBy = actorId;
  item.statusHistory.push({
    from,
    to,
    reason: normalizeWhitespace(reason),
    by: actorId,
  });
  await item.save();
  return populatedItemQuery(ItemMaster.findById(item._id));
}

export async function getItemMaster(companyId, itemId, { picker = false } = {}) {
  if (!mongoose.isValidObjectId(itemId)) throw fail('Invalid Item id', 400, 'INVALID_ITEM_ID');
  const query = ItemMaster.findOne({ _id: itemId, companyId });
  if (picker) query.select(ITEM_LIST_VIEWS.get('picker'));
  const item = await populatedItemQuery(query);
  if (!item) throw fail('Item was not found', 404, 'ITEM_MASTER_NOT_FOUND');
  return item;
}

export async function getItemMasterEditContext(companyId, itemId) {
  if (!mongoose.isValidObjectId(itemId)) throw fail('Invalid Item id', 400, 'INVALID_ITEM_ID');
  const [rawItem, context] = await Promise.all([
    ItemMaster.findOne({ _id: itemId, companyId }).lean(),
    itemSetupContext(companyId),
  ]);
  if (!rawItem) throw fail('Item was not found', 404, 'ITEM_MASTER_NOT_FOUND');
  const item = hydrateItemRelations(rawItem, context);
  const familyId = item.familyId?._id || item.familyId;
  const form = formSchemaFromSetup(context, familyId);

  const referenceAttributes = form.attributes.filter(
    attribute => attribute.dataType === 'reference' && attribute.referenceFamilyCode,
  );
  const familyCodes = new Set(referenceAttributes.map(attribute => normalizeMasterCode(attribute.referenceFamilyCode)));
  const optionsByFamily = new Map(await Promise.all([...familyCodes].map(async familyCode => [
    familyCode, await listItemMasterOptions(companyId, { familyCode }),
  ])));

  return {
    item,
    setup: context.setup,
    form,
    referenceOptions: Object.fromEntries(referenceAttributes.map(attribute => [
      attribute.code, optionsByFamily.get(normalizeMasterCode(attribute.referenceFamilyCode)),
    ])),
  };
}

const deletionDependencyChecks = Object.freeze([
  {
    code: 'ITEM_PACKING_OPTIONS',
    label: 'Item packing options',
    count: (companyId, itemId) => ItemPackingOption.countDocuments({
      companyId, $or: [{ itemId }, { packingItemId: itemId }, { outerItemId: itemId },
        { 'history.packingItemId': itemId }, { 'history.outerItemId': itemId }],
    }),
  },
  {
    code: 'INVENTORY_TRANSACTIONS',
    label: 'Posted inventory transactions',
    count: (companyId, itemId) => InventoryTransaction.countDocuments({
      companyId,
      'entries.itemId': itemId,
    }),
  },
  {
    code: 'INVENTORY_LOTS',
    label: 'Inventory lots',
    count: (companyId, itemId) => InventoryLot.countDocuments({ companyId, itemId }),
  },
  {
    code: 'PACKAGING_USAGE',
    label: 'Inventory lots packed with this Item',
    count: (companyId, itemId) => InventoryLot.countDocuments({
      companyId,
      'packagingComponents.itemId': itemId,
    }),
  },
  {
    code: 'INVENTORY_BALANCES',
    label: 'Inventory balance records',
    count: (companyId, itemId) => InventoryBalance.countDocuments({ companyId, itemId }),
  },
  {
    code: 'INVENTORY_SERIALS',
    label: 'Inventory serial or barcode records',
    count: (companyId, itemId) => InventorySerial.countDocuments({ companyId, itemId }),
  },
  {
    code: 'INVENTORY_VALUATION',
    label: 'Inventory valuation records',
    count: (companyId, itemId) => InventoryCostBalance.countDocuments({ companyId, itemId }),
  },
  {
    code: 'MANUFACTURING_RECIPES',
    label: 'Bills of Materials (BOMs)',
    count: (companyId, itemId) => ManufacturingRecipe.countDocuments({
      companyId,
      $or: [
        { outputItemId: itemId },
        { 'components.itemId': itemId },
        { 'byProducts.itemId': itemId },
        { 'packingRule.packItemId': itemId },
      ],
    }),
  },
  {
    code: 'PRODUCTION_ORDERS',
    label: 'Production orders',
    count: (companyId, itemId) => ProductionOrder.countDocuments({
      companyId,
      $or: [
        { outputItemId: itemId },
        { 'materials.itemId': itemId },
      ],
    }),
  },
  {
    code: 'MIXING_BATCHES',
    label: 'Mixing batches',
    count: (companyId, itemId) => CampaignOperationEntry.countDocuments({
      companyId, type: 'MIX', 'materials.itemId': itemId,
    }),
  },
]);

// Look at open, completed and cancelled documents, including lines that
// reference the SKU only as packing. Keep a bounded preview for the dialog.
const commercialReferences = [
  [SalesOrder, 'SALES_ORDERS', 'Sales orders', 'number', '/sales-orders', ['lines.itemId', 'lines.packingItemId']],
  [DispatchOrder, 'DISPATCH_ORDERS', 'Dispatch orders', 'reference', '/inventory/dispatch', ['lines.itemId', 'lines.packingItemId', 'scans.itemId']],
  [SalesVoucher, 'SALES_VOUCHERS', 'Sales vouchers', 'number', '/sales', ['lines.itemId']],
  [PurchaseOrder, 'PURCHASE_ORDERS', 'Purchase orders', 'poNumber', '/procurement/orders', ['lines.itemId']],
  [GoodsReceipt, 'GOODS_RECEIPTS', 'Goods receipts', 'grnNumber', '/procurement/receipts', ['lines.itemId']],
  [PurchaseInvoice, 'PURCHASE_INVOICES', 'Purchase invoices', 'invoiceNumber', '/procurement/invoices', ['lines.itemId', 'variances.itemId']],
  [PurchaseReturn, 'PURCHASE_RETURNS', 'Purchase returns', 'returnNumber', '/procurement/returns', ['lines.itemId']],
];

async function commercialDeletionBlockers(companyId, itemId) {
  return Promise.all(commercialReferences.map(async ([Model, code, label, field, path, keys]) => {
    const matches = keys.map(key => ({ [key]: itemId }));
    const filter = { companyId, ...(matches.length === 1 ? matches[0] : { $or: matches }) };
    const rows = await Model.find(filter).select(Model === DispatchOrder ? field + ' vehicleNo' : field)
      .sort({ _id: -1 }).limit(6).lean();
    const count = rows.length < 6 ? rows.length : await Model.countDocuments(filter);
    return { code, label, count, documents: rows.slice(0, 5).map(row => ({
      id: row._id, number: [row[field] || String(row._id), row.vehicleNo].filter(Boolean).join(' · '),
      href: path + '/' + row._id,
    })) };
  }));
}

export async function assessItemMasterDeletion(companyId, itemId, includePackingVersion = false) {
  const item = await ItemMaster.findOne({ _id: itemId, companyId })
    .select(includePackingVersion ? '_id sku name status +packingWriteVersion' : '_id sku name status')
    .lean();
  if (!item) throw fail('Item was not found', 404, 'ITEM_MASTER_NOT_FOUND');

  const [counts, documents] = await Promise.all([
    Promise.all(deletionDependencyChecks.map(check => check.count(companyId, item._id))),
    commercialDeletionBlockers(companyId, item._id),
  ]);
  const blockers = deletionDependencyChecks
    .map((check, index) => ({
      code: check.code,
      label: check.label,
      count: counts[index],
    }))
    .concat(documents).filter(check => check.count > 0);

  if (!isPermanentlyDeletableItemStatus(item.status)) {
    blockers.unshift({
      code: 'ITEM_IS_ACTIVE',
      label: 'An Active Item must be blocked or archived before permanent deletion',
      count: 1,
    });
  }

  return {
    item,
    allowed: blockers.length === 0,
    blockers,
    recommendation: blockers.length
      ? 'Preserve business history: block or archive this Item instead of deleting it.'
      : 'This inactive and unreferenced Item can be permanently deleted.',
  };
}

export async function deleteItemMaster(companyId, itemId, confirmation) {
  const assessment = await assessItemMasterDeletion(companyId, itemId, true);
  const packingVersion = assessment.item.packingWriteVersion ?? null;
  delete assessment.item.packingWriteVersion;
  const suppliedConfirmation = String(confirmation || '').trim().toUpperCase();
  if (suppliedConfirmation !== assessment.item.sku) {
    throw fail(
      'Type the complete Item SKU to confirm permanent deletion',
      400,
      'ITEM_DELETE_CONFIRMATION_INVALID',
    );
  }
  if (!assessment.allowed) {
    throw fail(
      'This Item cannot be permanently deleted because business history depends on it',
      409,
      'ITEM_DELETE_BLOCKED',
      assessment,
    );
  }

  const result = await ItemMaster.deleteOne({
    _id: assessment.item._id,
    companyId,
    status: { $ne: 'active' },
    packingWriteVersion: packingVersion,
  });
  if (result.deletedCount !== 1) {
    throw fail(
      'The Item changed while deletion was being confirmed. Refresh and try again.',
      409,
      'ITEM_DELETE_STALE',
    );
  }
  return assessment.item;
}

export function itemPickerSearchTokens(search) {
  // Split standalone dimensions while preserving SKU segments such as PLAN-1X2.
  const text = normalizeTextValue(search).replace(
    /(?<![\w.-])\d+(?:\.\d+)?(?:\s*[x×]\s*\d+(?:\.\d+)?){1,2}(?![\w-])/g,
    size => size.replace(/[x×]/g, ' '),
  );
  return [...new Set(text
    .split(/[^a-z0-9°]+/)
    .filter(Boolean).map(token => token.slice(0, 24)))].slice(0, 10);
}

export function stockItemSearchFilter(search) {
  const terms = itemPickerSearchTokens(String(search || '').slice(0, 150).replace(/(\d)\s*[°º]\s*c\b/gi, '$1'));
  if (!terms.length) return {};
  // Search indexed prefixes, including item families. Also match real fields
  // so older items without prefixes and partial item names still work.
  return { $and: terms.map(term => {
    const literal = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const partial = new RegExp(literal, 'i');
    const specification = new RegExp(`(?:^|[^a-z0-9])${literal}`, 'i');
    return { $or: [{ searchTokens: term }, { name: partial }, { sku: partial },
      { 'attributes.displayValue': specification }, { 'attributes.normalizedValue': specification },
      { 'attributes.unit': specification }] };
  }) };
}

const ITEM_LIST_VIEWS = new Map([
  ['catalog', 'sku name familyId itemClassId attributes.displayValue attributes.code baseUom catchUom capabilities.manufacturable status'],
  ['picker', 'sku name description familyId itemClassId attributes baseUom catchUom catchMode nominalFactor trackingPolicy capabilities status'],
]);

export async function withCatalogBomStatus(companyId, items) {
  if (!items.length) return items;
  const match = ManufacturingRecipe.find({
    companyId, outputItemId: { $in: items.map(item => item._id) },
  }).cast();
  const groups = await ManufacturingRecipe.aggregate([
    { $match: match },
    { $group: { _id: '$outputItemId', statuses: { $addToSet: '$status' } } },
  ]);
  const byOutput = new Map(groups.map(({ _id, statuses }) => [
    String(_id), ['ACTIVE', 'DRAFT', 'OBSOLETE'].find(status => statuses.includes(status)),
  ]));
  return items.map(item => ({ ...item, bomStatus: byOutput.get(String(item._id)) ?? null }));
}

export async function listItemMasters(companyId, query = {}, eligibilityFilter = {}) {
  const limit = Math.min(Math.max(Number(query.limit) || 25, 1), 100);
  const filter = { ...eligibilityFilter, companyId };
  if (query.cursor) {
    if (!mongoose.isValidObjectId(query.cursor)) throw fail('Invalid cursor', 400, 'INVALID_CURSOR');
    filter._id = { ...filter._id, $lt: query.cursor };
  }
  if (query.familyId) filter.familyId = query.familyId;
  if (query.itemClassId) filter.itemClassId = query.itemClassId;
  if (query.brandType) {
    if (!['plain', 'branded'].includes(query.brandType)) throw fail('Invalid packing brand type', 400, 'INVALID_BRAND_TYPE');
    filter.attributes = { $elemMatch: { code: 'brand_type', normalizedValue: query.brandType } };
  }
  if (query.serialTracked === 'true') filter['trackingPolicy.serialTracked'] = true;
  for (const capability of [
    'inventory',
    'purchasable',
    'manufacturable',
    'consumable',
    'sellable',
  ]) {
    if (query[capability] === 'true') filter[`capabilities.${capability}`] = true;
    if (query[capability] === 'false') filter[`capabilities.${capability}`] = false;
  }
  if (query.status) {
    const statuses = String(query.status).split(',').map(value => value.trim()).filter(Boolean);
    if (statuses.some(status => !ITEM_MASTER_STATUSES.includes(status))) {
      throw fail('Invalid Item status filter', 400, 'INVALID_ITEM_MASTER_STATUS');
    }
    filter.status = { $in: statuses };
  }
  if (query.search) {
    if (query.searchMode === 'picker') {
      const tokens = itemPickerSearchTokens(query.search);
      if (tokens.length) filter.searchTokens = tokens.length === 1 ? tokens[0] : { $all: tokens };
    } else {
      const token = normalizeTextValue(query.search).split(/[^a-z0-9°]+/).filter(Boolean)[0];
      if (token) filter.searchTokens = token.slice(0, 24);
    }
  }

  const setupPromise = itemSetupContext(companyId);
  if ((query.itemClassCode && !filter.itemClassId) || (query.familyCode && !filter.familyId)) {
    const { classes, families } = (await setupPromise).setup;
    if (query.itemClassCode && !filter.itemClassId) {
      const code = normalizeMasterCode(query.itemClassCode);
      filter.itemClassId = { $in: classes.filter(row => row.code === code).map(row => row._id) };
    }
    if (query.familyCode && !filter.familyId) {
      const code = normalizeMasterCode(query.familyCode);
      filter.familyId = { $in: families.filter(row => row.code === code && row.status === 'active').map(row => row._id) };
    }
  }
  const rowsQuery = ItemMaster.find(filter).sort({ _id: -1 }).limit(limit + 1).lean();
  const projection = ITEM_LIST_VIEWS.get(query.view);
  if (projection) rowsQuery.select(projection);
  const [rows, context] = await Promise.all([rowsQuery, setupPromise]);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const data = page.map(item => hydrateItemRelations(item, context));
  return {
    data,
    meta: {
      limit,
      hasMore,
      nextCursor: hasMore ? String(data[data.length - 1]._id) : null,
    },
  };
}

export async function listItemMasterOptions(companyId, query = {}) {
  const familyCode = normalizeMasterCode(query.familyCode);
  const withSpecs = query.view === 'picker';
  if (!familyCode) {
    throw fail('Reference familyCode is required', 400, 'REFERENCE_FAMILY_REQUIRED');
  }
  const family = await ItemFamily.findOne({
    companyId,
    code: familyCode,
    status: 'active',
  }).select(withSpecs ? 'code name' : '_id').lean();
  if (!family) {
    throw fail('Reference Item Family was not found', 404, 'REFERENCE_FAMILY_NOT_FOUND');
  }

  const filter = {
    companyId,
    familyId: family._id,
    status: 'active',
  };
  const search = normalizeTextValue(query.search);
  if (search) {
    const token = search.split(/[^a-z0-9°]+/).filter(Boolean)[0];
    if (token) filter.searchTokens = token.slice(0, 24);
  }
  const rows = await ItemMaster.find(filter)
    .select(withSpecs ? 'sku name baseUom attributes' : '_id sku name')
    .sort({ name: 1, sku: 1 })
    .limit(100)
    .lean();
  const familyId = withSpecs ? { ...family, name: formatShotName(family.name, familyCode) } : null;
  return rows.map(item => {
    const name = formatShotName(formatDisplayName(item.name), familyCode);
    return {
      value: item._id,
      label: `${item.sku} — ${name}`,
      ...(withSpecs ? { name, sku: item.sku, baseUom: item.baseUom, attributes: item.attributes ?? [], familyId } : {}),
    };
  });
}

export async function listItemSetup(companyId) {
  return (await itemSetupContext(companyId)).setup;
}

async function itemSetupContext(companyId) {
  const key = String(companyId);
  const ttlMs = itemSetupCacheTtlMs();
  const now = Date.now();
  const cached = itemSetupCache.get(key);
  if (ttlMs && cached?.expiresAt > now) {
    itemSetupCache.delete(key);
    itemSetupCache.set(key, cached);
    return cached.promise;
  }

  const promise = (async () => {
    const [classes, rawFamilies, rawAttributes] = await Promise.all([
      ItemClass.find({ companyId, status: 'active' }).sort({ name: 1 }).lean(),
      ItemFamily.find({ companyId, status: { $ne: 'archived' } }).sort({ name: 1 }).lean(),
      ItemAttributeDefinition.find({ companyId, status: 'active' }).sort({ label: 1 }).lean(),
    ]);
    const attributes = rawAttributes.map(definition => isDimensionDefinition(definition)
      ? { ...definition, validation: attributeValidation(definition) }
      : definition);
    const classesById = new Map(classes.map(itemClass => [String(itemClass._id), itemClass]));
    const families = rawFamilies.map(family => ({
      ...family,
      name: formatShotName(family.name, family.code),
      itemClassId: classesById.get(String(family.itemClassId)) || family.itemClassId,
    }));
    return {
      setup: { classes, families, attributes },
      classesById,
      familiesById: new Map(families.map(row => [String(row._id), row])),
      attributesById: new Map(attributes.map(row => [String(row._id), row])),
    };
  })();

  if (ttlMs) {
    itemSetupCache.delete(key);
    itemSetupCache.set(key, { expiresAt: now + ttlMs, promise });
    if (itemSetupCache.size > MAX_SETUP_CACHE_COMPANIES) {
      itemSetupCache.delete(itemSetupCache.keys().next().value);
    }
  }
  try {
    return await promise;
  } catch (error) {
    if (itemSetupCache.get(key)?.promise === promise) itemSetupCache.delete(key);
    throw error;
  }
}

function hydrateItemRelations(item, { classesById, familiesById }) {
  const itemClass = classesById.get(String(item.itemClassId?._id || item.itemClassId));
  const family = familiesById.get(String(item.familyId?._id || item.familyId));
  return {
    ...item,
    name: formatShotName(formatDisplayName(item.name), family?.code),
    itemClassId: itemClass
      ? {
          _id: itemClass._id,
          code: itemClass.code,
          name: itemClass.name,
          capabilities: itemClass.capabilities,
          status: itemClass.status,
        }
      : item.itemClassId,
    familyId: family
      ? {
          _id: family._id,
          code: family.code,
          name: family.name,
          uomPolicy: family.uomPolicy,
          trackingPolicy: family.trackingPolicy,
          capabilities: family.capabilities,
          status: family.status,
        }
      : item.familyId,
  };
}
