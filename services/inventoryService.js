import crypto from 'crypto';
import mongoose from 'mongoose';
import ApprovedPackingBatch from '../models/ApprovedPackingBatch.js';
import InventoryBalance from '../models/InventoryBalance.js';
import InventoryCostBalance from '../models/InventoryCostBalance.js';
import InventoryLot from '../models/InventoryLot.js';
import InventorySerial from '../models/InventorySerial.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemPackingOption from '../models/ItemPackingOption.js';
import { approvedPackingKey, dispatchPackingFilter, resolvePackingOption } from './itemPackingOptionService.js';
import ItemClass from '../models/ItemClass.js';
import ItemMaster from '../models/ItemMaster.js';
import ManufacturingRecipe, { activeRecipeAt, effectiveRecipeFilter } from '../models/ManufacturingRecipe.js';
import Warehouse from '../models/Warehouse.js';
import Campaign from '../models/Campaign.js';
import Company from '../models/Company.js';
import DispatchOrder, { DispatchSerialClaim } from '../models/DispatchOrder.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import { listItemSetup, stockItemSearchFilter } from './itemMasterService.js';
import { AppError } from '../utils/errorHandler.js';
import { oneStockBatch, stockPackingIdentity } from '../utils/stockBatchIdentity.js';
import {
  flushInventoryFailureAlerts,
  persistInventoryAlertChecks,
  queueInsufficientAccountingStockAlert,
  queueInventoryTransactionAlerts,
  resetInventoryTransactionAlerts,
} from './inventoryAlertService.js';
import {
  generateInventorySerialBatch,
  isValidInventorySerial,
} from '../utils/serialNumber.js';

const EPSILON = 1e-9;
const roundQuantity = value => Number(Number(value).toFixed(6));
const roundMoney = value => Number(Number(value).toFixed(4));
const listLimit = (value, fallback = 50, max = 200) => Math.min(Math.max(Number(value) || fallback, 1), max);
const fail = (message, statusCode = 400, code = 'INVENTORY_ERROR', details = null) =>
  new AppError(message, { statusCode, code, details });
const normalizeOptional = value => String(value ?? '').trim() || null;
const normalizeCode = value => String(value ?? '').trim().toUpperCase();
const serialTracked = item => Boolean(item?.trackingPolicy?.serialTracked);
const transactionContext = new WeakMap();

export const shouldCreateTraceSerials = (item, sourceType, skipSerials = false) =>
  serialTracked(item)
  && !skipSerials
  && ['MANUAL_RECEIPT', 'PROD_GATEWAY'].includes(normalizeCode(sourceType));

export function validateManualSerializedUnits(quantity, units, baseUom = 'unit') {
  if (!Number.isInteger(quantity) || !Array.isArray(units) || units.length !== quantity) {
    throw fail(
      `Manual serialized receipts require exactly ${quantity} individual ${baseUom} weight rows`,
      400,
      'SERIAL_QUANTITY_MISMATCH',
      { expected: quantity, received: Array.isArray(units) ? units.length : 0 },
    );
  }
  return true;
}

function positive(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw fail(`${field} must be greater than zero`, 400, 'INVALID_INVENTORY_QUANTITY', {
      field,
    });
  }
  return roundQuantity(number);
}

function nonNegative(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw fail(`${field} cannot be negative`, 400, 'INVALID_INVENTORY_VALUE', { field });
  }
  return roundMoney(number);
}

function enforceWholeUnit(item, quantity, field = 'quantity') {
  if (['roll', 'nos'].includes(item.baseUom) && !Number.isInteger(quantity)) {
    throw fail(
      `${field} must be a whole number for UOM ${item.baseUom}`,
      400,
      'WHOLE_UNIT_QUANTITY_REQUIRED',
      { field, uom: item.baseUom },
    );
  }
}

function objectId(value, field) {
  if (!mongoose.isValidObjectId(value)) {
    throw fail(`${field} is invalid`, 400, 'INVALID_ID', { field });
  }
}

function transactionNo(type) {
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  return `${type.slice(0, 3)}-${date}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
}

function generatedLotNo(item) {
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  return `${item.sku}-${date}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

async function loadContext(companyId, itemId, warehouseId, session, {
  item: checkedItem, warehouseVerified = false,
} = {}) {
  objectId(companyId, 'companyId');
  objectId(itemId, 'itemId');
  objectId(warehouseId, 'warehouseId');
  const context = transactionContext.get(session);
  const itemKey = `${companyId}:${itemId}`;
  const warehouseKey = `${companyId}:${warehouseId}`;
  let item = checkedItem ?? context?.items.get(itemKey);
  if (!item) {
    item = await ItemMaster.findOne({
      _id: itemId,
      companyId,
      status: 'active',
      'capabilities.inventory': true,
    }).session(session).lean();
    if (item) context?.items.set(itemKey, item);
  }
  if (!item) {
    throw fail(
      'Active inventory-enabled Item Master was not found',
      404,
      'INVENTORY_ITEM_NOT_FOUND',
    );
  }
  if (!warehouseVerified && !context?.warehouses.has(warehouseKey)) {
    if (!await Warehouse.exists({ _id: warehouseId, companyId, status: 'active' }).session(session)) {
      throw fail('Active Warehouse was not found', 404, 'WAREHOUSE_NOT_FOUND');
    }
    context?.warehouses.add(warehouseKey);
  }
  return item;
}

async function findExisting(companyId, idempotencyKey, session = null) {
  if (!idempotencyKey) {
    throw fail('idempotencyKey is required', 400, 'IDEMPOTENCY_KEY_REQUIRED');
  }
  if (String(idempotencyKey).length > 240) {
    throw fail('idempotencyKey is too long', 400, 'INVALID_IDEMPOTENCY_KEY');
  }
  const query = InventoryTransaction.findOne({ companyId, idempotencyKey });
  if (session) query.session(session);
  return query.lean();
}

export async function runTransaction(work, timings) {
  const startedAt = performance.now();
  const session = await mongoose.startSession();
  try {
    let output;
    try {
      await session.withTransaction(async () => {
        resetInventoryTransactionAlerts(session);
        // withTransaction may rerun this callback with a new database snapshot.
        transactionContext.set(session, { items: new Map(), warehouses: new Set() });
        output = await work(session);
        const queueStart = performance.now();
        await persistInventoryAlertChecks(session);
        if (timings) timings.alertQueueMs = Math.round(performance.now() - queueStart);
      });
      if (timings) {
        timings.transactionMs = Math.round(performance.now() - startedAt);
        timings.alertMs = 0; // Low-stock checks now run in the worker.
      }
      return output;
    } catch (error) {
      const alertsStartedAt = performance.now();
      await flushInventoryFailureAlerts(session);
      if (timings) {
        timings.transactionMs = Math.round(alertsStartedAt - startedAt);
        timings.alertMs = Math.round(performance.now() - alertsStartedAt);
      }
      throw error;
    }
  } finally {
    transactionContext.delete(session);
    await session.endSession();
  }
}

async function applyBalance({
  companyId,
  item,
  warehouseId,
  bin,
  lot,
  qualityStatus,
  processStatus,
  quantityDelta,
  catchDelta,
  session,
  verifyCatchStock = false,
}) {
  const filter = {
    companyId,
    itemId: item._id,
    warehouseId,
    bin,
    lotId: lot._id,
    qualityStatus,
    processStatus,
  };
  const availableMovement = qualityStatus === 'AVAILABLE'
    && ['AVAILABLE', 'PACKED'].includes(processStatus);
  if (quantityDelta < 0) {
    filter.onHand = { $gte: Math.abs(quantityDelta) };
    if (availableMovement) filter.available = { $gte: Math.abs(quantityDelta) };
    if (verifyCatchStock && catchDelta < 0) filter.catchOnHand = { $gte: Math.abs(catchDelta) };
  }
  const update = {
    $inc: {
      onHand: quantityDelta,
      available: availableMovement ? quantityDelta : 0,
      ...(catchDelta === null ? {} : { catchOnHand: catchDelta }),
    },
    $setOnInsert: {
      companyId,
      itemId: item._id,
      warehouseId,
      bin,
      lotId: lot._id,
      qualityStatus,
      processStatus,
      baseUom: item.baseUom,
      catchUom: item.catchUom || null,
      reserved: 0,
    },
  };
  const balance = await InventoryBalance.findOneAndUpdate(
    filter,
    update,
    {
      new: true,
      upsert: quantityDelta > 0,
      runValidators: true,
      session,
    },
  );
  if (!balance) throw fail('Insufficient available stock', 409, 'INSUFFICIENT_STOCK');
  return balance;
}

async function addAccountingValue(companyId, itemId, quantity, value, session, checkedBalance) {
  let balance = checkedBalance ?? await InventoryCostBalance.findOne({ companyId, itemId }).session(session);
  if (!balance) {
    balance = new InventoryCostBalance({
      companyId,
      itemId,
      quantity: 0,
      inventoryValue: 0,
      movingAverageCost: 0,
    });
  }
  balance.quantity = roundQuantity(balance.quantity + quantity);
  balance.inventoryValue = roundMoney(balance.inventoryValue + value);
  if (balance.quantity < -EPSILON || balance.inventoryValue < -0.01) {
    throw fail('Inventory valuation would become negative', 409, 'NEGATIVE_INVENTORY_VALUE');
  }
  if (balance.quantity <= EPSILON) {
    balance.quantity = 0;
    balance.inventoryValue = 0;
    balance.movingAverageCost = 0;
  } else {
    balance.movingAverageCost = roundMoney(balance.inventoryValue / balance.quantity);
  }
  await balance.save({ session });
  return balance;
}

async function checkAccountingStock(companyId, item, quantity, session, context = {}) {
  const itemId = item._id;
  const balance = await InventoryCostBalance.findOne({ companyId, itemId }).session(session);
  if (!balance || balance.quantity + EPSILON < quantity) {
    queueInsufficientAccountingStockAlert(session, {
      companyId,
      item,
      itemId,
      requestedQuantity: quantity,
      balance: balance?.toObject() ?? null,
      context,
    });
    throw fail(
      `Accounting stock is insufficient for ${item.name}`,
      409,
      'INSUFFICIENT_COST_BALANCE',
      {
        itemId,
        sku: item.sku,
        requestedQuantity: quantity,
        accountingQuantity: Number(balance?.quantity || 0),
        shortage: roundQuantity(Math.max(0, quantity - Number(balance?.quantity || 0))),
        baseUom: item.baseUom,
      },
    );
  }
  return balance;
}

function receiptCatchQuantity(item, input, quantity) {
  if (item.catchMode === 'NONE') return null;
  if (input.catchQuantity !== null && input.catchQuantity !== undefined && input.catchQuantity !== '') {
    return positive(input.catchQuantity, 'catchQuantity');
  }
  if (item.catchMode === 'NOMINAL') {
    return roundQuantity(quantity * Number(item.nominalFactor || 0));
  }
  if (item.catchMode === 'MEASURED') {
    if (input.allowMissingCatchQuantity === true) return null;
    throw fail(
      `Measured ${item.catchUom} is required for ${item.name}`,
      400,
      'MEASURED_CATCH_QUANTITY_REQUIRED',
    );
  }
  return null;
}

const humanizeAttribute = value => String(value || '')
  .replaceAll('_', ' ')
  .replace(/\b\w/g, letter => letter.toUpperCase());

const traceSpecifications = (attributes = []) => (attributes || []).map(attribute => ({
  code: attribute.code,
  label: humanizeAttribute(attribute.code),
  value: attribute.displayValue || attribute.normalizedValue,
  unit: attribute.unit || null,
}));

function validDateOrNull(value, field) {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw fail(`${field} is invalid`, 400, 'INVALID_INVENTORY_DATE', { field });
  }
  return date;
}

async function traceContext(companyId, item, input, lotNo, session, checkedTrace) {
  const company = checkedTrace ? checkedTrace.company
    : await Company.findById(companyId).session(session).select('companyName').lean();
  if (!company) throw fail('Company was not found', 409, 'COMPANY_NOT_FOUND');
  let campaign = null;
  if (input.campaignId) {
    objectId(input.campaignId, 'campaignId');
    campaign = checkedTrace ? checkedTrace.campaign : await Campaign.findOne({ _id: input.campaignId, companyId })
      .session(session)
      .select('_id name')
      .lean();
    if (!campaign) throw fail('Campaign was not found for this company', 404, 'CAMPAIGN_NOT_FOUND');
  }
  return {
    campaign,
    snapshot: {
      manufacturerName: normalizeOptional(input.manufacturerName) || company.companyName,
      productName: item.name,
      sku: item.sku,
      campaignName: campaign?.name || null,
      lotNo,
      specifications: traceSpecifications(item.attributes),
    },
  };
}

async function uniqueSerialBatch(count, session) {
  const output = new Set();
  while (output.size < count) {
    const candidates = generateInventorySerialBatch(count - output.size);
    const existing = new Set((await InventorySerial.find({
      serialNo: { $in: candidates },
    }).session(session).distinct('serialNo')));
    candidates.filter(serialNo => !existing.has(serialNo)).forEach(serialNo => output.add(serialNo));
  }
  return [...output];
}

async function requireFinishedGoodBom(companyId, item, at, session) {
  if (!item.capabilities?.manufacturable || !await ItemClass.exists({
    _id: item.itemClassId, companyId, code: 'FINISHED_GOOD',
  }).session(session)) return;
  const when = validDateOrNull(at, 'manufacturedAt') || new Date();
  const bom = await ManufacturingRecipe.exists(effectiveRecipeFilter(companyId, item._id, when)).session(session);
  if (!bom) throw fail(
    `An approved, effective BOM is required to post production of ${item.sku}. Open Items → BOMs.`,
    409, 'FINISHED_GOOD_BOM_REQUIRED',
  );
}

async function receiptLine(
  companyId,
  input,
  session,
  { updateAccounting = true, skipSerials = false, gatewayPacking = null, checkedContext, onSerials, newConversionOutput = false } = {},
) {
  const item = await loadContext(companyId, input.itemId, input.warehouseId, session, checkedContext);
  const quantity = positive(input.quantity, 'quantity');
  enforceWholeUnit(item, quantity);
  const unitCost = nonNegative(input.unitCost ?? 0, 'unitCost');
  const value = roundMoney(quantity * unitCost);
  const bin = normalizeOptional(input.bin);
  let lotNo = normalizeCode(input.lotNo) || generatedLotNo(item);
  const qualityStatus = normalizeCode(input.qualityStatus) || 'AVAILABLE';
  if (!['AVAILABLE', 'HOLD', 'REJECTED'].includes(qualityStatus)) {
    throw fail('qualityStatus is invalid', 400, 'INVALID_QUALITY_STATUS');
  }
  const processStatus = normalizeCode(input.processStatus) || 'AVAILABLE';
  const sourceType = normalizeCode(input.sourceType);
  if (!checkedContext?.bomVerified && (newConversionOutput
    || ['MANUAL_RECEIPT', 'CAMPAIGN_OUTPUT'].includes(sourceType))) {
    await requireFinishedGoodBom(companyId, item, input.manufacturedAt || input.effectiveAt, session);
  }
  const preservePacking = sourceType === 'TRANSFER' && input.preservePacking === true;
  if (![
    'AVAILABLE',
    'DRAWN',
    'DRYING',
    'DRIED_AWAITING_QC',
    'EDGED',
    'PACKED',
    'REJECTED',
  ].includes(processStatus)) {
    throw fail('processStatus is invalid', 400, 'INVALID_PROCESS_STATUS');
  }
  const suppliedUnits = Array.isArray(input.units)
    ? input.units
    : (Array.isArray(input.serials) ? input.serials : []);
  // Serials are immutable manufacturing trace records. Create them only at a
  // production/manual manufacturing receipt, never for transfers, packing,
  // repacking, sales, issues, or other technical inventory transactions.
  const traceableReceipt = shouldCreateTraceSerials(item, sourceType, skipSerials);
  const ncRoll = traceableReceipt && qualityStatus === 'REJECTED' && (checkedContext?.isBlanket
    ?? await ItemFamily.exists({ companyId, _id: item.familyId, code: 'BLANKET' }).session(session));
  const managesSerials = traceableReceipt && !ncRoll;
  let serialUnits = suppliedUnits;
  if (managesSerials) {
    if (!Number.isInteger(quantity) || quantity > 1000) {
      throw fail(
        'Serialized receipt quantity must be a whole number between 1 and 1000',
        400,
        'INVALID_SERIAL_QUANTITY',
      );
    }
    if (sourceType === 'MANUAL_RECEIPT' && item.catchMode === 'MEASURED') {
      validateManualSerializedUnits(quantity, suppliedUnits, item.baseUom);
    }
    if (!serialUnits.length) serialUnits = Array.from({ length: quantity }, () => ({}));
    if (serialUnits.length !== quantity) {
      throw fail(
        `Serialized receipts require one unit row for each ${item.baseUom}`,
        400,
        'SERIAL_QUANTITY_MISMATCH',
      );
    }
    if (item.catchMode === 'NOMINAL') {
      serialUnits = serialUnits.map(unit => ({
        ...unit,
        catchQuantity: unit.catchQuantity ?? Number(item.nominalFactor || 0),
        catchSource: unit.catchSource || 'NOMINAL',
      }));
    }
    const missingMeasured = serialUnits.some(unit => !(Number(unit.catchQuantity) > 0));
    if (item.catchMode === 'MEASURED' && missingMeasured && qualityStatus === 'AVAILABLE') {
      throw fail(
        `Every serialized ${item.baseUom} requires its own measured ${item.catchUom}`,
        400,
        'SERIAL_WEIGHT_REQUIRED',
      );
    }
  }
  // Older manual clients send one weight per roll. Preserve their total for NC even without serials.
  const allUnitWeightsPresent = (managesSerials || (ncRoll && serialUnits.length === quantity))
    && serialUnits.every(unit => Number(unit.catchQuantity) > 0);
  const unitCatchTotal = allUnitWeightsPresent
    ? roundQuantity(serialUnits.reduce(
      (total, unit) => total + Number(unit.catchQuantity),
      0,
    ))
    : null;
  if (
    unitCatchTotal !== null
    && input.catchQuantity !== null
    && input.catchQuantity !== undefined
    && input.catchQuantity !== ''
    && Math.abs(Number(input.catchQuantity) - unitCatchTotal) > 0.001
  ) {
    throw fail(
      'The receipt weight must equal the sum of the individual serial weights',
      400,
      'SERIAL_CATCH_QUANTITY_MISMATCH',
    );
  }
  const catchQuantity = receiptCatchQuantity(item, {
    ...input,
    catchQuantity: unitCatchTotal ?? input.catchQuantity,
  }, quantity);
  const manualReason = normalizeOptional(input.manualReason);
  if (
    managesSerials
    && ['MANUAL_RECEIPT', 'PROD_GATEWAY'].includes(sourceType)
    && serialUnits.some(unit => !validDateOrNull(
      unit.manufacturedAt ?? input.manufacturedAt,
      'manufacturedAt',
    ))
  ) {
    throw fail(
      'Manufacture date and time is required for every serialized unit',
      400,
      'SERIAL_MANUFACTURED_AT_REQUIRED',
    );
  }
  if (managesSerials && sourceType === 'MANUAL_RECEIPT' && !manualReason) {
    throw fail(
      'A reason is required for a manual serialized receipt',
      400,
      'MANUAL_SERIAL_REASON_REQUIRED',
    );
  }
  if (
    managesSerials
    && (
      sourceType === 'PROD_GATEWAY'
      || ['PRODUCTION', 'GATEWAY_FALLBACK'].includes(normalizeCode(input.receiptMode))
    )
    && !input.campaignId
  ) {
    throw fail('Campaign is required for production receipts', 400, 'CAMPAIGN_REQUIRED');
  }

  const lotScope = { companyId, itemId: item._id, warehouseId: input.warehouseId };
  let lot = await InventoryLot.findOne({ ...lotScope, lotNo }).session(session);
  if (sourceType === 'PROD_GATEWAY' && gatewayPacking && lot && lot.packingKey !== gatewayPacking.packingKey) {
    // A BOM revision can change the bag during a batch. Keep each roll's original bag trace.
    const variant = crypto.createHash('sha256').update(`${lotNo}|${gatewayPacking.packingKey}`).digest('hex').slice(0, 20).toUpperCase();
    lotNo = `${lotNo.slice(0, 79)}-${variant}`;
    lot = await InventoryLot.findOne({ ...lotScope, lotNo }).session(session);
  }
  if (lot) {
    const differences = [
      lot.qualityStatus !== qualityStatus && 'quality',
      lot.processStatus !== processStatus && 'process status',
      normalizeOptional(lot.bin) !== bin && 'bin',
      Math.abs(lot.unitCost - unitCost) > 0.0001 && 'unit cost',
      preservePacking && normalizeOptional(lot.packingKey) !== normalizeOptional(input.packingKey) && 'packing',
      lot.campaignId && input.campaignId && String(lot.campaignId) !== String(input.campaignId) && 'campaign',
    ].filter(Boolean);
    if (differences.length) throw fail(
      'An existing lot cannot be reused with different location, quality or cost',
      409,
      'LOT_IDENTITY_CONFLICT',
      { differingFields: differences },
    );
  }
  if (!lot) {
    [lot] = await InventoryLot.create([{
      companyId,
      itemId: item._id,
      campaignId: input.campaignId || null,
      warehouseId: input.warehouseId,
      bin,
      lotNo,
      qualityStatus,
      processStatus,
      receivedAt: input.receivedAt || new Date(),
      manufacturedAt: input.manufacturedAt || null,
      expiresAt: input.expiresAt || null,
      supplierPartyId: input.supplierPartyId || null,
      supplierLotNo: normalizeOptional(input.supplierLotNo),
      originalQuantity: quantity,
      onHandQuantity: quantity,
      originalCatchQuantity: catchQuantity,
      onHandCatchQuantity: catchQuantity,
      baseUom: item.baseUom,
      catchUom: item.catchUom || null,
      unitCost,
      remainingValue: value,
      sourceType,
      sourceId: normalizeOptional(input.sourceId),
      parentLotIds: input.parentLotIds || [],
      ...(preservePacking ? {
        packingKey: input.packingKey || null,
        packingLabel: input.packingLabel || null,
        packagingComponents: input.packagingComponents || [],
      } : {}),
      ...gatewayPacking,
    }], { session });
  } else {
    if (gatewayPacking) lot.set(gatewayPacking);
    if (!lot.campaignId && input.campaignId) lot.campaignId = input.campaignId;
    lot.status = 'OPEN';
    lot.originalQuantity = roundQuantity(lot.originalQuantity + quantity);
    lot.onHandQuantity = roundQuantity(lot.onHandQuantity + quantity);
    lot.remainingValue = roundMoney(lot.remainingValue + value);
    if (catchQuantity !== null) {
      lot.originalCatchQuantity = roundQuantity((lot.originalCatchQuantity || 0) + catchQuantity);
      lot.onHandCatchQuantity = roundQuantity((lot.onHandCatchQuantity || 0) + catchQuantity);
    }
    await lot.save({ session });
  }

  await applyBalance({
    companyId,
    item,
    warehouseId: input.warehouseId,
    bin,
    lot,
    qualityStatus,
    processStatus,
    quantityDelta: quantity,
    catchDelta: catchQuantity,
    session,
  });
  if (updateAccounting) {
    await addAccountingValue(companyId, item._id, quantity, value, session);
  }

  let createdSerials = [];
  if (managesSerials) {
    const trace = await traceContext(companyId, item, input, lot.lotNo, session, checkedContext?.trace);
    const generatedSerials = await uniqueSerialBatch(quantity, session);
    createdSerials = await InventorySerial.insertMany(serialUnits.map((unit, index) => ({
      companyId,
      itemId: item._id,
      lotId: lot._id,
      campaignId: trace.campaign?._id || null,
      serialNo: generatedSerials[index],
      warehouseId: input.warehouseId,
      bin,
      qualityStatus: qualityStatus === 'AVAILABLE' ? 'ACCEPTED' : qualityStatus,
      baseQuantity: 1,
      catchQuantity: unit.catchQuantity ?? null,
      catchUom: item.catchUom || null,
      catchSource: unit.catchSource || (item.catchMode === 'NOMINAL' ? 'NOMINAL' : 'MANUAL'),
      manufacturedAt: validDateOrNull(unit.manufacturedAt ?? input.manufacturedAt, 'manufacturedAt'),
      measuredAt: validDateOrNull(unit.measuredAt, 'measuredAt')
        || (unit.catchQuantity ? new Date() : null),
      manualReason,
      traceSnapshot: trace.snapshot,
      parentSerialId: unit.parentSerialId || null,
      sourceType,
      sourceId: normalizeOptional(input.sourceId),
    })), { session, ordered: true });
    onSerials?.(createdSerials);
  }

  return {
    direction: 'IN',
    itemId: item._id,
    warehouseId: input.warehouseId,
    bin,
    qualityStatus,
    processStatus,
    quantity,
    catchQuantity,
    baseUom: item.baseUom,
    catchUom: item.catchUom || null,
    unitCost,
    value,
    lotId: lot._id,
    lotNo: lot.lotNo,
    allocations: [],
    serialIds: createdSerials.map(serial => serial._id),
  };
}

function issueLotFilter(companyId, item, input) {
  const filter = {
    companyId,
    itemId: item._id,
    warehouseId: input.warehouseId,
    qualityStatus: normalizeCode(input.qualityStatus) || 'AVAILABLE',
    processStatus: input.processStatus
      ? normalizeCode(input.processStatus)
      : { $in: ['AVAILABLE', 'PACKED'] },
    status: 'OPEN',
    onHandQuantity: { $gt: 0 },
    ...(input.bin !== undefined ? { bin: normalizeOptional(input.bin) } : {}),
    ...(input.lotNo ? { lotNo: normalizeCode(input.lotNo) } : {}),
  };
  if (Object.prototype.hasOwnProperty.call(input, 'packingKey')) {
    filter.packingKey = normalizeCode(input.packingKey) === 'UNPACKED'
      ? null
      : normalizeCode(input.packingKey);
  }
  return filter;
}

const issueLotFields = 'onHandQuantity reservedQuantity onHandCatchQuantity remainingValue bin qualityStatus processStatus lotNo unitCost';
const liveRollStates = ['AVAILABLE', 'RESERVED'];

async function debitIssueLot(companyId, item, input, lot, quantity, catchQuantity, session, exactWeight = false) {
  if (roundQuantity(lot.onHandQuantity - (lot.reservedQuantity || 0)) < quantity) {
    throw fail('This quantity is reserved for a sales order.', 409, 'STOCK_RESERVED');
  }
  const physicalValue = roundMoney(lot.remainingValue * (quantity / lot.onHandQuantity));
  const closesLot = lot.onHandQuantity - quantity <= EPSILON;
  const updated = await InventoryLot.updateOne(
    { _id: lot._id, onHandQuantity: closesLot ? lot.onHandQuantity : { $gte: quantity } },
    closesLot ? {
      $set: {
        onHandQuantity: 0,
        remainingValue: 0,
        status: 'CLOSED',
        ...(catchQuantity === null ? {} : { onHandCatchQuantity: 0 }),
      },
      $inc: { __v: 1 },
    } : {
      $inc: {
        onHandQuantity: -quantity,
        remainingValue: -physicalValue,
        ...(catchQuantity === null ? {} : { onHandCatchQuantity: -catchQuantity }),
      },
    },
    { session, runValidators: true },
  );
  if (!updated.matchedCount) throw fail('Stock changed while allocating lots', 409, 'STOCK_CONFLICT');
  await applyBalance({
    companyId,
    item,
    warehouseId: input.warehouseId,
    bin: lot.bin,
    lot,
    qualityStatus: lot.qualityStatus,
    processStatus: lot.processStatus,
    quantityDelta: -quantity,
    catchDelta: catchQuantity === null ? null : -catchQuantity,
    session,
    verifyCatchStock: exactWeight,
  });
  return {
    lotId: lot._id,
    lotNo: lot.lotNo,
    qualityStatus: lot.qualityStatus,
    processStatus: lot.processStatus,
    quantity,
    catchQuantity,
    unitCost: lot.unitCost,
    value: physicalValue,
  };
}

function untrackedRollStock(lot, liveSerials, catchUom = 'kg') {
  if (!liveSerials.length) {
    return { quantity: lot.onHandQuantity, catchQuantity: lot.onHandCatchQuantity, valid: true };
  }
  const quantity = roundQuantity(lot.onHandQuantity - liveSerials.length);
  const catchQuantity = roundQuantity(lot.onHandCatchQuantity - liveSerials.reduce(
    (total, serial) => total + Number(serial.catchQuantity || 0), 0,
  ));
  const valid = quantity >= 0 && catchQuantity >= 0
    && (quantity === 0 ? catchQuantity === 0 : catchQuantity > 0)
    && liveSerials.every(serial => serial.baseQuantity === 1
      && serial.catchUom === catchUom && Number(serial.catchQuantity) > 0);
  return { quantity, catchQuantity, valid };
}

async function readLiveRolls(companyId, lotId, session) {
  return InventorySerial.find({ companyId, lotId, state: { $in: liveRollStates } })
    .select('baseQuantity catchQuantity catchUom').session(session).lean();
}

async function allocateIssueLots(companyId, item, input, quantity, session, protectChoppingSerials = false, packingFilter) {
  const lots = InventoryLot.find({ ...issueLotFilter(companyId, item, input), ...packingFilter })
    .sort({ receivedAt: 1, _id: 1 })
    .select(issueLotFields)
    .session(session)
    .cursor({ batchSize: 32 });
  let remaining = quantity;
  const allocations = [];
  let allocationError;
  let heldSerializedStock = false;
  try {
    while (remaining > EPSILON) {
      const lot = await lots.next();
      if (!lot) break;
      const liveSerials = protectChoppingSerials ? await readLiveRolls(companyId, lot._id, session) : [];
      if (liveSerials.length) heldSerializedStock = true;
      const untracked = untrackedRollStock(lot, liveSerials);
      if (!untracked.valid || untracked.quantity <= EPSILON) continue;
      const free = roundQuantity(lot.onHandQuantity - (lot.reservedQuantity || 0));
      if (free <= EPSILON) continue;
      const allocated = roundQuantity(Math.min(untracked.quantity, remaining, free));
      const catchQuantity = untracked.catchQuantity === null
        ? null
        : roundQuantity(untracked.catchQuantity * (allocated / untracked.quantity));
      allocations.push(await debitIssueLot(
        companyId, item, input, lot, allocated, catchQuantity, session, liveSerials.length > 0,
      ));
      remaining = roundQuantity(remaining - allocated);
    }
  } catch (error) {
    allocationError = error;
    throw error;
  } finally {
    try {
      await lots.close();
    } catch (error) {
      // Cursor cleanup must not hide validation errors or an original
      // transient DB error the driver can use to retry the transaction.
      if (!allocationError) throw error;
    }
  }
  if (remaining > EPSILON) {
    if (heldSerializedStock) {
      throw fail('Scan the individually tracked NC rolls or reduce the lot-only quantity', 409, 'NC_SERIAL_SCAN_REQUIRED');
    }
    throw fail(`Insufficient available stock for ${item.name}`, 409, 'INSUFFICIENT_STOCK', {
      itemId: item._id,
      sku: item.sku,
      warehouseId: input.warehouseId,
      requested: quantity,
      shortage: remaining,
    });
  }
  return allocations;
}

async function allocateScannedChoppingRolls(companyId, item, input, quantity, session) {
  const { serialNos } = input;
  if (!Array.isArray(serialNos) || serialNos.length !== quantity || serialNos.length > 1000
    || new Set(serialNos).size !== serialNos.length
    || serialNos.some(serialNo => typeof serialNo !== 'string' || !isValidInventorySerial(serialNo))) {
    throw fail('Provide one valid, unique serial number for each scanned NC roll', 400, 'INVALID_NC_SERIALS');
  }
  if (!serialTracked(item) || item.baseUom !== 'roll' || item.catchUom !== 'kg'
    || normalizeCode(input.qualityStatus) !== 'REJECTED' || normalizeCode(input.processStatus) !== 'REJECTED') {
    throw fail('Scan individually weighed rejected Blanket rolls for chopping', 400, 'INVALID_NC_SERIAL_ITEM');
  }
  const serials = await InventorySerial.find({
    companyId, itemId: item._id, warehouseId: input.warehouseId, serialNo: { $in: serialNos },
    state: 'AVAILABLE', qualityStatus: 'REJECTED', baseQuantity: 1, catchUom: 'kg',
    catchSource: { $in: ['PLC_PI', 'MANUAL'] }, catchQuantity: { $gt: 0 },
  }).select('lotId catchQuantity').session(session).lean();
  if (serials.length !== serialNos.length) {
    throw fail('Each scanned NC roll must be available and have a recorded individual weight', 409, 'NC_SERIAL_UNAVAILABLE');
  }
  const serialIds = serials.map(serial => serial._id);
  if (await DispatchSerialClaim.exists({ companyId, _id: { $in: serialIds } }).session(session)
    || await DispatchOrder.exists({ companyId, status: 'ASSIGNED', 'scans.serialId': { $in: serialIds } }).session(session)) {
    throw fail('Remove the scanned rolls from dispatch before chopping them', 409, 'NC_SERIAL_DISPATCH_RESERVED');
  }
  const serialsByLot = new Map();
  for (const serial of serials) {
    const lotId = String(serial.lotId);
    if (!serialsByLot.has(lotId)) serialsByLot.set(lotId, []);
    serialsByLot.get(lotId).push(serial);
  }

  const lotIds = [...serialsByLot.keys()];
  const lots = await InventoryLot.find({ ...issueLotFilter(companyId, item, input), _id: { $in: lotIds } })
    .sort({ receivedAt: 1, _id: 1 })
    .select(`${issueLotFields} reservedQuantity`).session(session).lean();
  if (lots.length !== lotIds.length) {
    throw fail('A scanned NC roll is outside the selected rejected stock lot or location', 409, 'NC_SERIAL_LOT_UNAVAILABLE');
  }
  const allocations = [];
  for (const lot of lots) {
    const selected = serialsByLot.get(String(lot._id));
    const live = await readLiveRolls(companyId, lot._id, session);
    if (!untrackedRollStock(lot, live).valid || Number(lot.reservedQuantity || 0) > 0) {
      throw fail('Reconcile this rejected lot and its available roll weights before chopping', 409, 'NC_SERIAL_LOT_MISMATCH');
    }
    const weightKg = roundQuantity(selected.reduce((total, serial) => total + serial.catchQuantity, 0));
    allocations.push(await debitIssueLot(companyId, item, input, lot, selected.length, weightKg, session, true));
  }
  const consumed = await InventorySerial.updateMany(
    { companyId, _id: { $in: serialIds }, state: 'AVAILABLE', qualityStatus: 'REJECTED' },
    { $set: { state: 'CONSUMED' }, $inc: { __v: 1 } },
    { session, runValidators: true },
  );
  if (consumed.matchedCount !== serialIds.length) throw fail('A scanned NC roll changed while posting', 409, 'NC_SERIAL_UNAVAILABLE');
  return { allocations, serialIds };
}

// A reconciled count identifies a lot, not individual historical barcodes. Consume
// unlabelled rolls first, then allocate eligible old labels in creation order.
async function allocateReconciledNcLot(companyId, item, input, quantity, session) {
  const lot = await InventoryLot.findOne(issueLotFilter(companyId, item, input))
    .select(issueLotFields).session(session).lean();
  if (!lot || !Number.isSafeInteger(quantity) || quantity > lot.onHandQuantity - (lot.reservedQuantity || 0)) {
    throw fail('The selected NC lot has insufficient unreserved rolls.', 409, 'INSUFFICIENT_STOCK');
  }
  const live = await InventorySerial.find({ companyId, lotId: lot._id, state: { $in: liveRollStates } })
    .select('state qualityStatus baseQuantity catchQuantity catchUom').sort({ createdAt: 1, _id: 1 }).session(session).lean();
  const unlabelledCount = lot.onHandQuantity - live.length;
  const measured = live.filter(row => row.catchQuantity > 0);
  const groupedCount = lot.onHandQuantity - measured.length;
  const groupedKg = roundQuantity(lot.onHandCatchQuantity - measured.reduce((kg, row) => kg + row.catchQuantity, 0));
  if (!Number.isSafeInteger(unlabelledCount) || unlabelledCount < 0 || !(lot.onHandCatchQuantity > 0)
    || live.some(row => row.baseQuantity !== 1 || (row.catchQuantity > 0 && row.catchUom !== 'kg'))
    || (groupedCount ? groupedKg <= 0 : groupedKg !== 0)) {
    throw fail('The recorded roll count and weights in this NC lot need review.', 409, 'NC_SERIAL_LOT_MISMATCH');
  }
  const labelCount = Math.max(0, quantity - unlabelledCount);
  let selected = [];
  if (labelCount) {
    const eligible = live.filter(row => row.state === 'AVAILABLE' && row.qualityStatus === 'REJECTED');
    const ids = eligible.map(row => row._id);
    const claimed = await DispatchSerialClaim.distinct('_id', { companyId, _id: { $in: ids } }).session(session);
    const assigned = await DispatchOrder.distinct('scans.serialId',
      { companyId, status: 'ASSIGNED', 'scans.serialId': { $in: ids } }).session(session);
    const held = new Set([...claimed, ...assigned].map(String));
    selected = eligible.filter(row => !held.has(String(row._id))).slice(0, labelCount);
    if (selected.length !== labelCount) {
      throw fail('The selected lot has too few unreserved rejected rolls.', 409, 'NC_SERIAL_UNAVAILABLE');
    }
  }
  const selectedMeasured = selected.filter(row => row.catchQuantity > 0);
  const groupWeight = groupedCount ? groupedKg * (quantity - selectedMeasured.length) / groupedCount : 0;
  const weight = roundQuantity(groupWeight + selectedMeasured.reduce((kg, row) => kg + row.catchQuantity, 0));
  const allocation = await debitIssueLot(companyId, item, input, lot, quantity, weight, session, true);
  const serialIds = selected.map(row => row._id);
  if (serialIds.length) {
    const updated = await InventorySerial.updateMany({ companyId, lotId: lot._id, _id: { $in: serialIds },
      state: 'AVAILABLE', qualityStatus: 'REJECTED' }, { $set: { state: 'CONSUMED' }, $inc: { __v: 1 } }, { session });
    if (updated.matchedCount !== serialIds.length) throw fail('NC stock changed while posting.', 409, 'NC_SERIAL_UNAVAILABLE');
  }
  return { allocations: [allocation], serialIds };
}

// Prefer FIFO when a whole set of physical packs fits the order. A short pack can
// also combine with other short packs, so a greedy-only selection is insufficient.
function wholePacksForQuantity(lots, quantity) {
  const eligible = lots.filter(lot => Number.isSafeInteger(lot.onHandQuantity)
    && lot.onHandQuantity > 0 && lot.onHandQuantity <= quantity && !(lot.reservedQuantity > 0));
  let remaining = quantity;
  const fifo = [];
  for (const lot of eligible) {
    if (lot.onHandQuantity > remaining) continue;
    fifo.push(lot);
    remaining -= lot.onHandQuantity;
    if (!remaining) return fifo;
  }
  const error = () => fail('Select stock whose whole physical pack counts add up to the ordered quantity.', 409, 'DISPATCH_WHOLE_PACKS_REQUIRED');
  if (eligible.reduce((sum, lot) => sum + lot.onHandQuantity, 0) < quantity) throw error();

  const packSizes = new Map();
  for (const lot of eligible) {
    const size = lot.onHandQuantity;
    if (!packSizes.has(size)) packSizes.set(size, []);
    packSizes.get(size).push(lot);
  }
  // Group equal-size lots in powers of two so the search is independent of
  // the number of identical packs. Keep the oldest lots when consuming a size.
  const reachable = new Map([[0, null]]);
  for (const [size, group] of packSizes) {
    let available = Math.min(group.length, Math.floor(quantity / size));
    for (let batch = 1; available > 0; batch *= 2) {
      const count = Math.min(batch, available);
      available -= count;
      for (const previous of [...reachable.keys()]) {
        const total = previous + size * count;
        if (total > quantity || reachable.has(total)) continue;
        reachable.set(total, { previous, size, count });
        if (total === quantity) {
          const counts = new Map();
          for (let current = quantity; current; ) {
            const step = reachable.get(current);
            counts.set(step.size, (counts.get(step.size) || 0) + step.count);
            current = step.previous;
          }
          return [...counts].flatMap(([packSize, needed]) => packSizes.get(packSize).slice(0, needed));
        }
      }
    }
  }
  throw error();
}

async function readDispatchPackLots(companyId, item, input, quantity, packingFilter, session, ownedHolds = []) {
  const filter = { ...issueLotFilter(companyId, item, input), ...packingFilter };
  const lots = await InventoryLot.find(filter).select(issueLotFields + ' reservedQuantity')
    .sort({ receivedAt: 1, _id: 1 }).session(session || null).lean();
  if (ownedHolds.length) {
    const held = new Map();
    for (const row of ownedHolds) held.set(String(row.lotId), (held.get(String(row.lotId)) || 0) + row.quantity);
    for (const lot of lots) lot.reservedQuantity = Math.max(0, roundQuantity((lot.reservedQuantity || 0) - (held.get(String(lot._id)) || 0)));
  }
  return wholePacksForQuantity(lots, quantity);
}

export async function plannedDispatchPacks(companyId, warehouseId, line, ownedHolds) {
  try {
    const lots = await readDispatchPackLots(companyId, { _id: line.itemId }, { warehouseId }, line.quantity, dispatchPackingFilter(line), null, ownedHolds);
    return lots.map(lot => ({ lotNo: lot.lotNo, quantity: lot.onHandQuantity }));
  } catch (error) {
    if (error.code === 'DISPATCH_WHOLE_PACKS_REQUIRED') return [];
    throw error;
  }
}

async function allocateDispatchPacks(companyId, item, input, quantity, session, dispatch) {
  const lots = await readDispatchPackLots(companyId, item, input, quantity, dispatch.packingFilter, session);
  const allocations = [];
  for (const lot of lots) {
    allocations.push(await debitIssueLot(companyId, item, input, lot, lot.onHandQuantity, lot.onHandCatchQuantity, session));
  }
  return { allocations };
}

// Scoped sales dispatches consume the actual barcode lots, including their measured weight.
async function allocateDispatchSerials(companyId, item, input, quantity, session, dispatch) {
  const serials = await InventorySerial.find({ companyId, itemId: item._id, warehouseId: input.warehouseId,
    state: 'AVAILABLE', qualityStatus: 'ACCEPTED', _id: { $in: dispatch.serialIds } })
    .select('lotId baseQuantity catchQuantity catchUom').session(session).lean();
  if (serials.length !== quantity || serials.some(row => row.baseQuantity !== 1)) {
    throw fail('A scanned label changed. Review the dispatch.', 409, 'DISPATCH_SERIAL_UNAVAILABLE');
  }
  const byLot = new Map();
  for (const serial of serials) {
    const key = String(serial.lotId);
    if (!byLot.has(key)) byLot.set(key, []);
    byLot.get(key).push(serial);
  }
  const allocations = [];
  for (const [lotId, rows] of byLot) {
    const lot = await InventoryLot.findOne({ ...issueLotFilter(companyId, item, input),
      ...dispatch.packingFilter, _id: lotId, onHandQuantity: { $gte: rows.length } }).select(issueLotFields).session(session).lean();
    if (!lot) throw fail('The scanned lot no longer matches the order packing or available quantity.', 409, 'WRONG_DISPATCH_PACKING');
    if (dispatch.wholePacks && rows.length !== lot.onHandQuantity) {
      throw fail('Scan every unit of this physical pack, or choose a pack containing the required count.', 409, 'DISPATCH_WHOLE_PACKS_REQUIRED');
    }
    const hasWeight = lot.onHandCatchQuantity != null;
    if (hasWeight && rows.some(row => row.catchQuantity == null || row.catchUom !== item.catchUom)) {
      throw fail('A scanned label is missing its stock weight. Review the lot.', 409, 'DISPATCH_SERIAL_WEIGHT_MISSING');
    }
    const weight = hasWeight ? roundQuantity(rows.reduce((total, row) => total + row.catchQuantity, 0)) : null;
    if (hasWeight && (weight > lot.onHandCatchQuantity + EPSILON ||
      (rows.length === lot.onHandQuantity && Math.abs(weight - lot.onHandCatchQuantity) > EPSILON))) {
      throw fail('The scanned weights disagree with the stock lot.', 409, 'DISPATCH_SERIAL_WEIGHT_MISMATCH');
    }
    allocations.push(await debitIssueLot(companyId, item, input, lot, rows.length, weight, session, hasWeight));
  }
  const sold = await InventorySerial.updateMany({ companyId, _id: { $in: dispatch.serialIds }, state: 'AVAILABLE',
    qualityStatus: 'ACCEPTED' }, { $set: { state: 'SOLD' }, $inc: { __v: 1 } }, { session });
  if (sold.matchedCount !== quantity) throw fail('A scanned label changed. Review the dispatch.', 409, 'DISPATCH_SERIAL_UNAVAILABLE');
  return { allocations, serialIds: dispatch.serialIds };
}

async function issueLine(
  companyId,
  input,
  session,
  { updateAccounting = true, checkedContext, chopping = false, allocatedContents, dispatch } = {},
) {
  const item = await loadContext(companyId, input.itemId, input.warehouseId, session, checkedContext);
  const quantity = positive(input.quantity, 'quantity');
  enforceWholeUnit(item, quantity);
  const balance = await checkAccountingStock(companyId, item, quantity, session, {
    warehouseId: input.warehouseId,
    operation: normalizeCode(input.referenceType) || 'INVENTORY_ISSUE',
    referenceType: input.referenceType,
    referenceId: input.referenceId,
  });
  const accountingUnitCost = Number(balance.movingAverageCost || 0);
  const value = roundMoney(quantity * accountingUnitCost);
  let contents = allocatedContents;
  if (!contents) {
    if (dispatch?.serialIds) contents = await allocateDispatchSerials(companyId, item, input, quantity, session, dispatch);
    else if (dispatch?.wholePacks) contents = await allocateDispatchPacks(companyId, item, input, quantity, session, dispatch);
    else if (chopping === 'reconcile' && normalizeCode(input.qualityStatus) === 'REJECTED') {
      contents = await allocateReconciledNcLot(companyId, item, input, quantity, session);
    }
    else if (chopping && input.serialNos !== undefined) contents = await allocateScannedChoppingRolls(companyId, item, input, quantity, session);
    else contents = { allocations: await allocateIssueLots(companyId, item, input, quantity, session,
      chopping && serialTracked(item) && normalizeCode(input.qualityStatus) === 'REJECTED', dispatch?.packingFilter) };
  }
  const { allocations, serialIds } = contents;
  const catchQuantity = allocations.some(allocation => allocation.catchQuantity !== null)
    ? roundQuantity(allocations.reduce(
      (total, allocation) => total + Number(allocation.catchQuantity || 0),
      0,
    ))
    : null;
  if (updateAccounting) {
    // Lot and operational balance updates above don't touch the accounting row.
    await addAccountingValue(companyId, item._id, -quantity, -value, session, balance);
  }
  const allocatedProcesses = [...new Set(allocations.map(row => row.processStatus))];
  return {
    direction: 'OUT',
    itemId: item._id,
    warehouseId: input.warehouseId,
    bin: normalizeOptional(input.bin),
    qualityStatus: normalizeCode(input.qualityStatus) || 'AVAILABLE',
    processStatus: input.processStatus
      ? normalizeCode(input.processStatus)
      : (allocatedProcesses.length === 1 ? allocatedProcesses[0] : 'MIXED'),
    quantity,
    catchQuantity,
    baseUom: item.baseUom,
    catchUom: item.catchUom || null,
    unitCost: accountingUnitCost,
    value,
    lotId: allocations.length === 1 ? allocations[0].lotId : null,
    lotNo: allocations.length === 1 ? allocations[0].lotNo : null,
    allocations,
    ...(serialIds ? { serialIds } : {}),
  };
}

async function createPostedTransaction(companyId, actorId, input, entries, session, { reversalOf, packing, recipeId } = {}) {
  const totalValueIn = roundMoney(entries
    .filter(entry => entry.direction === 'IN')
    .reduce((total, entry) => total + entry.value, 0));
  const totalValueOut = roundMoney(entries
    .filter(entry => entry.direction === 'OUT')
    .reduce((total, entry) => total + entry.value, 0));
  const [transaction] = await InventoryTransaction.create([{
    companyId,
    transactionNo: transactionNo(input.type),
    type: input.type,
    idempotencyKey: input.idempotencyKey,
    effectiveAt: input.effectiveAt || new Date(),
    referenceType: normalizeCode(input.referenceType),
    referenceId: normalizeOptional(input.referenceId),
    reason: normalizeOptional(input.reason || input.manualReason),
    authorizationReference: normalizeOptional(input.authorizationReference),
    note: String(input.note || '').trim(),
    entries,
    totalValueIn,
    totalValueOut,
    processMetrics: input.processMetrics || undefined,
    reversalOf,
    recipeId,
    packing,
    createdBy: actorId,
  }], { session });
  queueInventoryTransactionAlerts(session, transaction);
  return transaction;
}

async function idempotentPost(companyId, idempotencyKey, work, timings) {
  // Check once in the transaction's snapshot. The unique index and the
  // duplicate-key recovery below still arbitrate concurrent submissions.
  try {
    return await runTransaction(async session => {
      const inside = await findExisting(companyId, idempotencyKey, session);
      if (inside) return { transaction: inside, duplicate: true };
      const transaction = await work(session);
      return { transaction, duplicate: false };
    }, timings);
  } catch (error) {
    if (error?.code === 11000) {
      const duplicate = await findExisting(companyId, idempotencyKey);
      if (duplicate) return { transaction: duplicate, duplicate: true };
    }
    throw error;
  }
}

async function withReceiptSerials(result, companyId, { includeQualityStatus = false, freshSerials } = {}) {
  const serialIds = (result.transaction?.entries || []).flatMap(entry => entry.serialIds || []);
  // This runs only after commit. A retried transaction can return another
  // writer's receipt, so never reuse serials from an abandoned attempt.
  if (!result.duplicate && freshSerials?.length === serialIds.length
    && freshSerials.every((serial, i) => serial._id.equals(serialIds[i]) && serial.companyId.equals(companyId))) {
    const serials = freshSerials.map(serial => {
      const { _id, serialNo, catchQuantity, catchUom, catchSource, manufacturedAt,
        traceSnapshot, lotId, qualityStatus } = serial.toObject();
      return { _id, serialNo, catchQuantity, catchUom, catchSource, manufacturedAt,
        traceSnapshot, lotId, ...(includeQualityStatus ? { qualityStatus } : {}) };
    });
    return { ...result, serials };
  }
  const serials = serialIds.length
    ? await InventorySerial.find({ companyId, _id: { $in: serialIds } })
      .select('serialNo catchQuantity catchUom catchSource manufacturedAt traceSnapshot lotId'
        + (includeQualityStatus ? ' qualityStatus' : ''))
      .sort({ createdAt: 1, _id: 1 })
      .lean()
    : [];
  return { ...result, serials };
}

export async function postReceipt(companyId, actorId, input = {}) {
  const result = await idempotentPost(companyId, input.idempotencyKey, async session => {
    const entry = await receiptLine(companyId, input, session);
    return createPostedTransaction(companyId, actorId, {
      ...input,
      type: 'RECEIPT',
    }, [entry], session);
  });
  return withReceiptSerials(result, companyId);
}

export async function postManualProductionReceipt(companyId, actorId, input = {}) {
  const result = await idempotentPost(companyId, input.idempotencyKey, async session => {
    const item = await loadContext(companyId, input.itemId, input.warehouseId, session);
    if (!item.capabilities?.manufacturable) {
      throw fail(
        'Manual production receipts can only use manufacturable Items',
        409,
        'ITEM_NOT_MANUFACTURABLE',
      );
    }
    const receiptMode = normalizeCode(input.receiptMode);
    if (!['PRODUCTION', 'GATEWAY_FALLBACK'].includes(receiptMode)) {
      throw fail(
        'Manual production receipt type must be Production or Gateway fallback',
        400,
        'INVALID_MANUAL_PRODUCTION_RECEIPT_TYPE',
      );
    }
    if (!input.campaignId) {
      throw fail('Campaign is required for production receipts', 400, 'CAMPAIGN_REQUIRED');
    }
    objectId(input.campaignId, 'campaignId');
    const campaign = await Campaign.findOne({
      _id: input.campaignId,
      companyId,
      status: 'RUNNING',
    }).session(session).select('_id').lean();
    if (!campaign) {
      throw fail(
        'A running Campaign is required for manual production receipts',
        409,
        'RUNNING_CAMPAIGN_REQUIRED',
      );
    }
    if (!validDateOrNull(input.manufacturedAt, 'manufacturedAt')) {
      throw fail(
        'Manufacture date and time is required',
        400,
        'MANUFACTURED_AT_REQUIRED',
      );
    }
    if (!normalizeOptional(input.manualReason)) {
      throw fail(
        'A reason is required for every manual production receipt',
        400,
        'MANUAL_PRODUCTION_REASON_REQUIRED',
      );
    }
    const referenceType = receiptMode === 'GATEWAY_FALLBACK' ? 'GATEWAY_FALLBACK' : 'MANUAL_PRODUCTION';
    const isBlanket = Boolean(await ItemFamily.exists({ _id: item.familyId, companyId, code: 'BLANKET' }).session(session));
    const ncRoll = isBlanket && normalizeCode(input.qualityStatus) === 'REJECTED';
    if (isBlanket && !ncRoll) {
      return packedBlanketReceipt(companyId, actorId, { ...input, receiptMode }, session,
        'MANUAL_RECEIPT', referenceType);
    }
    const entry = await receiptLine(companyId, {
      ...input,
      sourceType: 'MANUAL_RECEIPT',
      qualityStatus: ncRoll ? 'REJECTED' : 'AVAILABLE',
      processStatus: ncRoll ? 'REJECTED' : 'AVAILABLE',
      receiptMode,
    }, session, { checkedContext: { item, warehouseVerified: true, isBlanket } });
    return createPostedTransaction(companyId, actorId, {
      ...input,
      type: 'RECEIPT',
      referenceType,
    }, [entry], session);
  });
  return withReceiptSerials(result, companyId);
}

export async function postOpeningStockAdjustment(companyId, actorId, input = {}) {
  return idempotentPost(companyId, input.idempotencyKey, async session => {
    if (!normalizeOptional(input.reason)) {
      throw fail('Adjustment reason is required', 400, 'ADJUSTMENT_REASON_REQUIRED');
    }
    if (!normalizeOptional(input.referenceId)) {
      throw fail('Adjustment reference is required', 400, 'ADJUSTMENT_REFERENCE_REQUIRED');
    }
    if (!normalizeOptional(input.authorizationReference)) {
      throw fail(
        'Approval or authorization reference is required',
        400,
        'ADJUSTMENT_AUTHORIZATION_REQUIRED',
      );
    }
    if (input.unitCost === null || input.unitCost === undefined || input.unitCost === '') {
      throw fail('Opening stock valuation is required', 400, 'ADJUSTMENT_VALUATION_REQUIRED');
    }
    nonNegative(input.unitCost, 'unitCost');
    const effectiveAt = validDateOrNull(input.effectiveAt, 'effectiveAt') || new Date();
    const auditNote = [
      `Reason: ${String(input.reason).trim()}`,
      `Authorization: ${String(input.authorizationReference).trim()}`,
      normalizeOptional(input.note),
    ].filter(Boolean).join(' | ');
    const entry = await receiptLine(companyId, {
      ...input,
      sourceType: 'OPENING_STOCK',
      sourceId: String(input.referenceId).trim(),
      qualityStatus: normalizeCode(input.qualityStatus) || 'AVAILABLE',
      processStatus: normalizeCode(input.qualityStatus) === 'REJECTED'
        ? 'REJECTED'
        : 'AVAILABLE',
      receivedAt: effectiveAt,
    }, session, { skipSerials: true });
    return createPostedTransaction(companyId, actorId, {
      ...input,
      type: 'ADJUSTMENT',
      effectiveAt,
      referenceType: 'OPENING_STOCK_ADJUSTMENT',
      referenceId: String(input.referenceId).trim(),
      note: auditNote,
    }, [entry], session);
  });
}

export const eligibleGatewayPlasticBagItems = (items = []) => items.filter(item =>
  item?.status === 'active'
  && item?.familyId?.code === 'PLASTIC_BAG'
  && item?.itemClassId?.code === 'PACKAGING'
  && item?.capabilities?.inventory
  && item?.capabilities?.consumable
  && normalizeCode(item?.baseUom) === 'NOS');

// Keep missing references visible so BOM validation can report an invalid component.
function packingCodeLookup(companyId, model, field) {
  return [
    { $lookup: {
      from: model.collection.name,
      localField: field,
      foreignField: '_id',
      pipeline: [{ $match: { companyId } }, { $project: { code: 1 } }],
      as: field,
    } },
    { $unwind: { path: `$${field}`, preserveNullAndEmptyArrays: true } },
  ];
}

function packingRecipeLookup(companyId, manufacturedAt) {
  return { $lookup: {
    from: ManufacturingRecipe.collection.name,
    localField: '_id',
    foreignField: 'outputItemId',
    pipeline: [
      { $match: { companyId, ...(manufacturedAt ? activeRecipeAt(manufacturedAt) : { status: 'ACTIVE' }) } },
      { $limit: 1 },
      { $project: {
        effectiveFrom: 1, effectiveTo: 1, basisQuantity: 1,
        components: { $filter: {
          input: { $ifNull: ['$components', []] },
          as: 'line',
          cond: { $eq: [{ $toUpper: { $trim: { input: '$$line.stage' } } }, 'PACKING'] },
        } },
      } },
      { $lookup: {
        from: ItemMaster.collection.name,
        localField: 'components.itemId',
        foreignField: '_id',
        pipeline: [
          { $match: { companyId } },
          { $project: { sku: 1, name: 1, baseUom: 1, catchUom: 1, status: 1,
            capabilities: 1, familyId: 1, itemClassId: 1 } },
          ...packingCodeLookup(companyId, ItemFamily, 'familyId'),
          ...packingCodeLookup(companyId, ItemClass, 'itemClassId'),
        ],
        as: 'items',
      } },
    ],
    as: 'recipes',
  } };
}

export function gatewayBlanketPackingComponents(recipe, sku, manufacturedAt) {
  if (!recipe) throw fail(
    `Activate a BOM for Blanket ${sku} that is effective at its manufacture time and specifies its Plastic Bag. Open Items → BOMs.`,
    409, 'FINISHED_GOOD_BOM_REQUIRED',
  );
  if (
    (recipe.effectiveFrom && manufacturedAt < new Date(recipe.effectiveFrom))
    || (recipe.effectiveTo && manufacturedAt > new Date(recipe.effectiveTo))
  ) {
    throw fail(
      'The active Blanket BOM is not effective at the PLC manufacture time',
      409,
      'GATEWAY_BLANKET_RECIPE_NOT_EFFECTIVE',
    );
  }
  // A lookup returns each item only once. Preserve the quantity of
  // every BOM line, including multiple lines for the same packing item.
  const byId = new Map(recipe.items.map(item => [String(item._id), item]));
  const packingComponents = recipe.components.map(component => ({
    ...component, itemId: byId.get(String(component.itemId)),
  }));
  if (packingComponents.some(component => !component.itemId?.familyId)) {
    throw fail('Packing component or its family was not found for this company',
      409, 'GATEWAY_PLASTIC_BAG_COMPONENT_INVALID');
  }
  const plasticComponents = packingComponents.filter(component =>
    component.itemId.familyId.code === 'PLASTIC_BAG');
  if (!plasticComponents.length) {
    throw fail(
      'The active Blanket BOM must contain a PLASTIC_BAG component at the PACKING stage',
      409,
      'GATEWAY_PLASTIC_BAG_COMPONENT_REQUIRED',
    );
  }
  if (plasticComponents.some(component => component.itemId?.status !== 'active'
    || !component.itemId?.capabilities?.inventory
    || !component.itemId?.capabilities?.consumable
    || component.itemId?.itemClassId?.code !== 'PACKAGING')) {
    throw fail(
      'Gateway Plastic Bag components must be active, inventory-enabled consumable Packaging Items',
      409,
      'GATEWAY_PLASTIC_BAG_COMPONENT_INVALID',
    );
  }
  const plasticPerRoll = roundQuantity(plasticComponents.reduce(
    (total, component) => total + Number(component.quantity || 0) / Number(recipe.basisQuantity),
    0,
  ));
  if (!Number.isFinite(plasticPerRoll) || Math.abs(plasticPerRoll - 1) > EPSILON) {
    throw fail(
      'The active Blanket BOM must consume exactly one Plastic Bag per roll',
      409,
      'GATEWAY_PLASTIC_BAG_QUANTITY_INVALID',
      { configuredPerRoll: plasticPerRoll },
    );
  }
  const quantityById = new Map();
  for (const component of plasticComponents) {
    const id = String(component.itemId._id);
    quantityById.set(id, (quantityById.get(id) || 0) + Number(component.quantity));
  }
  return [...quantityById.keys()].sort().map(id => ({
    item: byId.get(id), quantity: roundQuantity(quantityById.get(id) / recipe.basisQuantity),
  }));
}

export function blanketBagForReceipt(recipe, sku, manufacturedAt) {
  const components = gatewayBlanketPackingComponents(recipe, sku, manufacturedAt);
  if (components.length !== 1 || components[0].item.baseUom !== 'nos') {
    throw fail('The Blanket BOM must use one active, stock-tracked Plastic Bag SKU counted in nos',
      409, 'GATEWAY_PLASTIC_BAG_COMPONENT_INVALID');
  }
  return components[0].item;
}

async function gatewayPackingContext(company, input, session, isGateway, manufacturedAt) {
  // Aggregations do not cast string ids. Recheck inventory setup inside the
  // posting transaction even when the gateway resolved it earlier.
  objectId(company, 'companyId');
  objectId(input.itemId, 'itemId');
  const companyId = new mongoose.Types.ObjectId(String(company));
  if (input.campaignId) objectId(input.campaignId, 'campaignId');
  const campaignId = input.campaignId ? new mongoose.Types.ObjectId(String(input.campaignId)) : null;
  const warehouses = [input.warehouseId];
  if (input.packagingWarehouseId) warehouses.push(input.packagingWarehouseId);
  const warehouseIds = warehouses.map(value => {
    objectId(value, 'warehouseId');
    return new mongoose.Types.ObjectId(String(value));
  });
  const [row] = await ItemMaster.aggregate([
    { $match: {
      _id: new mongoose.Types.ObjectId(String(input.itemId)),
      companyId,
      status: 'active',
      'capabilities.inventory': true,
      'capabilities.manufacturable': true,
    } },
    { $project: { searchText: 0, searchTokens: 0, statusHistory: 0 } },
    ...packingCodeLookup(companyId, ItemFamily, 'familyId'),
    packingRecipeLookup(companyId, isGateway ? manufacturedAt : null),
    { $lookup: {
      from: Warehouse.collection.name,
      pipeline: [
        { $match: { companyId, _id: { $in: warehouseIds }, status: 'active' } },
        { $project: { _id: 1 } },
      ],
      as: 'warehouses',
    } },
    { $lookup: {
      from: Company.collection.name,
      pipeline: [{ $match: { _id: companyId } }, { $project: { companyName: 1 } }],
      as: 'companies',
    } },
    { $lookup: {
      from: Campaign.collection.name,
      pipeline: [{ $match: { _id: campaignId, companyId } }, { $project: { name: 1 } }],
      as: 'campaigns',
    } },
  ]).session(session);
  if (row?.familyId?.code !== 'BLANKET') {
    throw fail(
      'Automatic gateway packing is only available for active manufacturable Blanket Items',
      409,
      'GATEWAY_PACKING_ITEM_INVALID',
    );
  }
  const { recipes, warehouses: active, companies, campaigns, ...blanket } = row;
  if (!warehouseIds.every(id => active.some(warehouse => id.equals(warehouse._id)))) {
    throw fail('Active Warehouse was not found', 404, 'WAREHOUSE_NOT_FOUND');
  }
  return { blanket, recipe: recipes[0],
    trace: { company: companies[0], campaign: campaigns[0] } };
}

async function packedBlanketReceipt(companyId, actorId, input, session, sourceType, referenceType, onSerials) {
  const isGateway = sourceType === 'PROD_GATEWAY';
  const manufacturedAt = validDateOrNull(input.manufacturedAt, 'manufacturedAt') || new Date();
  const { blanket, recipe, trace } = await gatewayPackingContext(companyId, input, session, isGateway, manufacturedAt);
  const quantity = positive(input.quantity, 'quantity');
  enforceWholeUnit(blanket, quantity);
  const materials = isGateway
    ? gatewayBlanketPackingComponents(recipe, blanket.sku, manufacturedAt)
    : [{ item: blanketBagForReceipt(recipe, blanket.sku, manufacturedAt), quantity: 1 }];
  const normalizedComponents = materials.map(({ item, quantity }) => ({ itemId: item._id, quantity, uom: item.baseUom }));
  const packingLabel = 'Plastic Bag';
  // Preserve the existing lot identity, including older BOMs with multiple material lines.
  const materialKey = normalizedComponents.map(row => `${row.itemId}:${row.quantity}`).join('|');
  const packingKey = `PACK-${crypto.createHash('sha256')
    .update(`plastic bag|${materialKey}`).digest('hex').slice(0, 20).toUpperCase()}`;
  const entries = [];
  for (const material of materials) {
    entries.push(await issueLine(companyId, {
      itemId: material.item._id, warehouseId: input.packagingWarehouseId || input.warehouseId,
      quantity: roundQuantity(material.quantity * quantity), qualityStatus: 'AVAILABLE',
    }, session, { checkedContext: { item: material.item, warehouseVerified: true } }));
  }
  const packagingValue = roundMoney(entries.reduce((sum, entry) => sum + entry.value, 0));
  const baseOutputValue = roundMoney(quantity * nonNegative(input.unitCost ?? 0, 'unitCost'));
  const packedLotNo = input.lotNo
    ? `${normalizeCode(input.lotNo).slice(0, 96)}-PB`
    : undefined;
  const receipt = await receiptLine(companyId, {
    ...input,
    quantity,
    lotNo: packedLotNo,
    unitCost: roundMoney((baseOutputValue + packagingValue) / quantity),
    qualityStatus: 'AVAILABLE',
    processStatus: 'PACKED',
    sourceType,
  }, session, {
    // This exact item was validated above using the same MongoDB session.
    checkedContext: { item: blanket, warehouseVerified: true, trace, bomVerified: true },
    onSerials,
    gatewayPacking: {
      packingLabel,
      packingKey,
      packagingComponents: normalizedComponents,
    },
  });
  return createPostedTransaction(companyId, actorId, {
    ...input,
    type: 'CONVERSION',
    referenceType,
  }, [...entries, receipt], session, { recipeId: recipe._id });
}

export async function postGatewayPackedBlanketReceipt(companyId, actorId, input = {}, timings) {
  let freshSerials;
  const result = await idempotentPost(companyId, input.idempotencyKey, session =>
    packedBlanketReceipt(companyId, actorId, input, session, 'PROD_GATEWAY',
      'PROD_GATEWAY_PACKED_BLANKET', serials => { freshSerials = serials; }), timings);
  return withReceiptSerials(result, companyId, { includeQualityStatus: true, freshSerials });
}

/**
 * Posts a receipt inside a caller-owned MongoDB transaction. This is used by
 * procurement so the GRN, purchase order and inventory transaction commit as
 * one atomic operation.
 */
export async function postReceiptInSession(
  companyId,
  actorId,
  input = {},
  session,
  { packing } = {},
) {
  if (!session) throw fail('A MongoDB session is required', 500, 'SESSION_REQUIRED');
  const existing = await findExisting(companyId, input.idempotencyKey, session);
  if (existing) return { transaction: existing, duplicate: true };
  const entry = await receiptLine(companyId, input, session, { gatewayPacking: packing });
  const transaction = await createPostedTransaction(companyId, actorId, {
    ...input,
    type: 'RECEIPT',
  }, [entry], session);
  return { transaction, duplicate: false };
}

export async function postIssue(companyId, actorId, input = {}) {
  return idempotentPost(companyId, input.idempotencyKey, async session => {
    const entry = await issueLine(companyId, input, session);
    return createPostedTransaction(companyId, actorId, {
      ...input,
      type: 'ISSUE',
    }, [entry], session);
  });
}

/** Posts an issue inside a caller-owned MongoDB transaction. */
export async function postIssueInSession(
  companyId,
  actorId,
  input = {},
  session,
  dispatch,
) {
  if (!session) throw fail('A MongoDB session is required', 500, 'SESSION_REQUIRED');
  const existing = await findExisting(companyId, input.idempotencyKey, session);
  if (existing) return { transaction: existing, duplicate: true };
  const entry = await issueLine(companyId, input, session, { dispatch });
  const transaction = await createPostedTransaction(companyId, actorId, {
    ...input,
    type: 'ISSUE',
  }, [entry], session);
  return { transaction, duplicate: false };
}

async function createMaterialIssue(companyId, actorId, input, session) {
  if (!Array.isArray(input.lines) || !input.lines.length) {
    throw fail('At least one material issue line is required', 400, 'ISSUE_LINES_REQUIRED');
  }
  const entries = [];
  for (const line of input.lines) {
    entries.push(await issueLine(companyId, {
      referenceType: input.referenceType,
      referenceId: input.referenceId,
      ...line,
    }, session));
  }
  return createPostedTransaction(companyId, actorId, { ...input, type: 'ISSUE' }, entries, session);
}

export async function postMaterialIssue(companyId, actorId, input = {}) {
  return idempotentPost(companyId, input.idempotencyKey,
    session => createMaterialIssue(companyId, actorId, input, session));
}

export async function postMaterialIssueInSession(companyId, actorId, input, session) {
  if (!session) throw fail('A MongoDB session is required', 500, 'SESSION_REQUIRED');
  const existing = await findExisting(companyId, input.idempotencyKey, session);
  return existing
    ? { transaction: existing, duplicate: true }
    : { transaction: await createMaterialIssue(companyId, actorId, input, session), duplicate: false };
}

export async function reverseMixingMaterialIssueInSession(companyId, actorId, input, session, { board = false } = {}) {
  if (!session) throw fail('A MongoDB session is required', 500, 'SESSION_REQUIRED');
  const reversalType = board ? 'BOARD_MIX_REVERSAL' : 'MIXING_BATCH_REVERSAL';
  const existing = await findExisting(companyId, input.idempotencyKey, session);
  if (existing) {
    if (existing.referenceType !== reversalType
      || existing.referenceId !== String(input.referenceId)
      || String(existing.reversalOf) !== String(input.issueTransactionId)) {
      throw fail('This batch stock reference is used by another transaction', 409, 'MIXING_STOCK_REFERENCE_CONFLICT');
    }
    return existing;
  }
  const issue = await InventoryTransaction.findOne({
    _id: input.issueTransactionId,
    companyId,
    type: 'ISSUE',
    referenceType: board ? 'BOARD_MIX' : 'MIXING_BATCH',
    referenceId: String(input.referenceId),
  }).session(session).lean();
  if (!issue?.entries?.length) {
    throw fail('The original stock issue for this mix was not found', 409, 'MIXING_STOCK_ISSUE_NOT_FOUND');
  }
  const entries = [];
  for (const line of issue.entries) {
    if (line.direction !== 'OUT' || line.serialIds?.length || !line.allocations?.length) {
      throw fail('The original material issue could not be restored', 409, 'MIXING_STOCK_ISSUE_INVALID');
    }
    const { itemId, warehouseId, baseUom, catchUom } = line;
    const item = { _id: itemId, baseUom, catchUom };
    let restoredQuantity = 0;
    let restoredValue = 0;
    for (const allocation of line.allocations) {
      const lot = await InventoryLot.findOne({ _id: allocation.lotId, companyId, itemId, warehouseId }).session(session);
      if (!lot) throw fail('An original material lot could not be restored', 409, 'MIXING_STOCK_LOT_NOT_FOUND');
      lot.onHandQuantity = roundQuantity(lot.onHandQuantity + allocation.quantity);
      lot.remainingValue = roundMoney(lot.remainingValue + allocation.value);
      if (allocation.catchQuantity != null) {
        lot.onHandCatchQuantity = roundQuantity((lot.onHandCatchQuantity || 0) + allocation.catchQuantity);
      }
      lot.status = 'OPEN';
      await lot.save({ session });
      const { bin, qualityStatus, processStatus } = lot;
      await applyBalance({
        companyId, item, warehouseId, bin, lot, qualityStatus, processStatus,
        quantityDelta: allocation.quantity, catchDelta: allocation.catchQuantity ?? null, session,
      });
      restoredQuantity = roundQuantity(restoredQuantity + allocation.quantity);
      // Carry forward the rounded cumulative value so multiple lots restore the original issue value exactly.
      const cumulativeValue = roundMoney(line.value * restoredQuantity / line.quantity);
      entries.push({
        direction: 'IN', itemId, warehouseId, bin, qualityStatus, processStatus,
        quantity: allocation.quantity, catchQuantity: allocation.catchQuantity,
        baseUom, catchUom, unitCost: line.unitCost, value: roundMoney(cumulativeValue - restoredValue),
        lotId: lot._id, lotNo: lot.lotNo,
      });
      restoredValue = cumulativeValue;
    }
    if (restoredQuantity !== line.quantity) {
      throw fail('The original material issue could not be restored', 409, 'MIXING_STOCK_ISSUE_INVALID');
    }
    await addAccountingValue(companyId, itemId, line.quantity, line.value, session);
  }
  return createPostedTransaction(companyId, actorId, {
    ...input,
    type: 'ADJUSTMENT',
    referenceType: reversalType,
  }, entries, session, { reversalOf: issue._id });
}

export async function postTransfer(companyId, actorId, input = {}) {
  return idempotentPost(companyId, input.idempotencyKey, async session => {
    if (String(input.fromWarehouseId) === String(input.toWarehouseId)
      && normalizeOptional(input.fromBin) === normalizeOptional(input.toBin)) {
      throw fail('Transfer destination must differ from source', 400, 'INVALID_TRANSFER');
    }
    const issue = await issueLine(companyId, {
      ...input,
      warehouseId: input.fromWarehouseId,
      bin: input.fromBin,
    }, session, { updateAccounting: false });
    const entries = [issue];
    for (const allocation of issue.allocations) {
      const sourceLot = await InventoryLot.findById(allocation.lotId).session(session).lean();
      const receipt = await receiptLine(companyId, {
        ...input,
        warehouseId: input.toWarehouseId,
        bin: input.toBin,
        quantity: allocation.quantity,
        catchQuantity: allocation.catchQuantity,
        lotNo: allocation.lotNo,
        unitCost: allocation.unitCost,
        sourceType: 'TRANSFER',
        parentLotIds: [allocation.lotId],
        preservePacking: true,
        packingKey: sourceLot.packingKey,
        packingLabel: sourceLot.packingLabel,
        packagingComponents: sourceLot.packagingComponents,
        campaignId: sourceLot.campaignId,
        manufacturedAt: sourceLot.manufacturedAt,
        expiresAt: sourceLot.expiresAt,
        supplierPartyId: sourceLot.supplierPartyId,
        supplierLotNo: sourceLot.supplierLotNo,
        qualityStatus: sourceLot.qualityStatus,
        processStatus: sourceLot.processStatus,
      }, session, { updateAccounting: false, skipSerials: true });
      if (sourceLot.packingKey?.startsWith('OPT-')) {
        if (sourceLot.onHandQuantity > EPSILON || sourceLot.reservedQuantity > 0) {
          throw fail('Transfer a complete unreserved physical pack', 409, 'PACK_CONTENTS_INCOMPLETE');
        }
        const packItem = await loadContext(companyId, issue.itemId, input.fromWarehouseId, session);
        if (serialTracked(packItem)) {
          const serials = await InventorySerial.find({
            companyId, itemId: issue.itemId, warehouseId: input.fromWarehouseId, lotId: allocation.lotId,
            state: 'AVAILABLE', qualityStatus: 'ACCEPTED',
          }).select('_id').session(session).lean();
          const serialIds = serials.map(row => row._id);
          if (serialIds.length !== allocation.quantity
            || await DispatchSerialClaim.exists({ companyId, _id: { $in: serialIds } }).session(session)
            || await DispatchOrder.exists({ companyId, status: 'ASSIGNED', 'scans.serialId': { $in: serialIds } }).session(session)) {
            throw fail('The pack contents are missing or already reserved for dispatch', 409, 'PACK_SERIAL_UNAVAILABLE');
          }
          const moved = await InventorySerial.updateMany({ companyId, lotId: allocation.lotId, _id: { $in: serialIds } }, {
            $set: { lotId: receipt.lotId, warehouseId: input.toWarehouseId, bin: receipt.bin }, $inc: { __v: 1 },
          }, { session });
          if (moved.matchedCount !== serialIds.length) throw fail('A pack serial changed during transfer', 409, 'PACK_SERIAL_CONFLICT');
          receipt.serialIds = serialIds;
          issue.serialIds = [...(issue.serialIds || []), ...serialIds];
        }
      }
      entries.push(receipt);
    }
    return createPostedTransaction(companyId, actorId, {
      ...input,
      type: 'TRANSFER',
    }, entries, session);
  });
}

async function createConversion(companyId, actorId, input, session, { chopping = false } = {}) {
    if (!Array.isArray(input.inputs) || !input.inputs.length) {
      throw fail('Conversion requires at least one input', 400, 'CONVERSION_INPUT_REQUIRED');
    }
    if (!Array.isArray(input.outputs) || !input.outputs.length) {
      throw fail('Conversion requires at least one output', 400, 'CONVERSION_OUTPUT_REQUIRED');
    }
    const entries = [];
    for (const row of input.inputs) {
      entries.push(await issueLine(companyId, row, session, { chopping }));
    }
    const inputValue = roundMoney(entries.reduce((total, entry) => total + entry.value, 0));
    const outputQuantities = input.outputs.map(output => positive(output.quantity, 'output.quantity'));
    const netProduced = new Map();
    for (const entry of entries) {
      const key = String(entry.itemId);
      netProduced.set(key, (netProduced.get(key) || 0) - entry.quantity);
    }
    input.outputs.forEach((output, index) => {
      const key = String(output.itemId);
      netProduced.set(key, (netProduced.get(key) || 0) + outputQuantities[index]);
    });
    const allocationWeights = input.outputs.map((output, index) => {
      const weight = output.costAllocationWeight === undefined
        ? outputQuantities[index]
        : positive(output.costAllocationWeight, 'costAllocationWeight');
      return weight;
    });
    const totalWeight = allocationWeights.reduce((total, weight) => total + weight, 0);
    let allocatedValue = 0;
    for (let index = 0; index < input.outputs.length; index += 1) {
      const output = input.outputs[index];
      const quantity = outputQuantities[index];
      const value = index === input.outputs.length - 1
        ? roundMoney(inputValue - allocatedValue)
        : roundMoney(inputValue * allocationWeights[index] / totalWeight);
      allocatedValue = roundMoney(allocatedValue + value);
      entries.push(await receiptLine(companyId, {
        ...output,
        quantity,
        unitCost: quantity ? value / quantity : 0,
        sourceType: 'CONVERSION',
        sourceId: input.referenceId,
        parentLotIds: entries
          .filter(entry => entry.direction === 'OUT')
          .flatMap(entry => entry.allocations.map(allocation => allocation.lotId)),
      }, session, { newConversionOutput: netProduced.get(String(output.itemId)) > EPSILON }));
    }
    let processMetrics;
    if (input.captureWeightYield) {
      const weightKg = entry => {
        if (entry.baseUom === 'kg') return Number(entry.quantity || 0);
        if (entry.catchUom === 'kg') return Number(entry.catchQuantity || 0);
        throw fail(
          'Weight yield can only be captured from kg base/catch quantities',
          409,
          'WEIGHT_YIELD_UOM_MISMATCH',
        );
      };
      const inputWeightKg = roundQuantity(entries
        .filter(entry => entry.direction === 'OUT')
        .reduce((total, entry) => total + weightKg(entry), 0));
      const outputWeightKg = roundQuantity(entries
        .filter(entry => entry.direction === 'IN')
        .reduce((total, entry) => total + weightKg(entry), 0));
      processMetrics = {
        inputWeightKg,
        outputWeightKg,
        processLossKg: roundQuantity(inputWeightKg - outputWeightKg),
        yieldPercent: inputWeightKg > 0
          ? roundQuantity(outputWeightKg / inputWeightKg * 100)
          : null,
      };
    }
    return createPostedTransaction(companyId, actorId, {
      ...input,
      type: 'CONVERSION',
      processMetrics,
    }, entries, session);
}

export async function postConversionInSession(companyId, actorId, input, session, options = {}) {
  const existing = await findExisting(companyId, input.idempotencyKey, session);
  if (existing) return { transaction: existing, duplicate: true };
  return { transaction: await createConversion(companyId, actorId, input, session, options), duplicate: false };
}

export async function postConversion(companyId, actorId, input = {}, options = {}) {
  const result = await idempotentPost(companyId, input.idempotencyKey,
    session => createConversion(companyId, actorId, input, session, options));
  const serialIds = (result.transaction?.entries || [])
    .flatMap(entry => entry.serialIds || []);
  result.serials = serialIds.length
    ? await InventorySerial.find({ companyId, _id: { $in: serialIds } })
      .select('serialNo catchQuantity catchUom catchSource manufacturedAt traceSnapshot lotId')
      .sort({ createdAt: 1, _id: 1 })
      .lean()
    : [];
  return result;
}

async function readPackSources(companyId, item, input, quantity, session) {
  const { serialNos, sourceLotNo, requireMatchingPacking } = input;
  const filter = issueLotFilter(companyId, item, {
    warehouseId: input.warehouseId,
    lotNo: sourceLotNo,
  });
  let serials = [];
  if (serialTracked(item)) {
    if (serialNos.length !== quantity || serialNos.some(no => !isValidInventorySerial(no))
      || new Set(serialNos).size !== serialNos.length) {
      throw fail('Scan a different valid serial for each unit in this pack', 400, 'PACK_SERIALS_REQUIRED');
    }
    serials = await InventorySerial.find({
      companyId, itemId: item._id, warehouseId: input.warehouseId, serialNo: { $in: serialNos },
      state: 'AVAILABLE', qualityStatus: 'ACCEPTED', baseQuantity: 1,
    }).select('lotId catchQuantity catchUom').session(session).lean();
    if (serials.length !== quantity) throw fail('One or more serials are unavailable for this item and warehouse', 409, 'PACK_SERIAL_UNAVAILABLE');
    const serialIds = serials.map(row => row._id);
    if (await DispatchSerialClaim.exists({ companyId, _id: { $in: serialIds } }).session(session)
      || await DispatchOrder.exists({ companyId, status: 'ASSIGNED', 'scans.serialId': { $in: serialIds } }).session(session)) {
      throw fail('A selected unit is already assigned to dispatch', 409, 'PACK_SERIAL_RESERVED');
    }
    filter._id = { $in: serials.map(row => row.lotId) };
  } else if (!sourceLotNo || serialNos.length) {
    throw fail('Enter the source lot number for lot-tracked stock', 400, 'PACK_SOURCE_LOT_REQUIRED');
  }
  const lots = await InventoryLot.find(filter)
    .select(`${issueLotFields} reservedQuantity originalQuantity packingKey packingLabel packagingComponents campaignId expiresAt manufacturedAt`)
    .session(session).lean();
  if (!lots.length || (serials.length && lots.length !== new Set(serials.map(s => String(s.lotId))).size)) {
    throw fail('The selected units are outside the available source lot or warehouse', 409, 'PACK_LOT_UNAVAILABLE');
  }
  if (requireMatchingPacking && serials.length > 1) {
    const byId = new Map(lots.map(lot => [String(lot._id), stockPackingIdentity(lot)]));
    if (!oneStockBatch(serials.map(serial => byId.get(String(serial.lotId))))) {
      throw fail('Scan rolls with the same SKU and source packing as the first roll.', 409, 'PACK_MIXED_SOURCE');
    }
  }
  return { lots, serials };
}

async function allocatePackContents(companyId, item, input, quantity, session) {
  const { sourceLotNo } = input;
  const { lots, serials } = await readPackSources(companyId, item, input, quantity, session);
  const selectedByLot = new Map();
  for (const row of serials) {
    const key = String(row.lotId);
    if (!selectedByLot.has(key)) selectedByLot.set(key, []);
    selectedByLot.get(key).push(row);
  }
  const optionKeys = lots.map(lot => /^OPT-([A-F0-9]{24})-\d+$/.exec(lot.packingKey || '')?.[1]).filter(Boolean);
  const outerByPackingKey = new Map();
  if (optionKeys.length) {
    const sourceOptions = await ItemPackingOption.find({ companyId, itemId: item._id, _id: { $in: optionKeys } })
      .select('choiceCode revision baseOnly outerItemId history').session(session).lean();
    for (const option of sourceOptions) {
      for (const version of [option, ...(option.history || [])]) {
        const baseOnly = version.baseOnly ?? (option.choiceCode === 10);
        outerByPackingKey.set(approvedPackingKey(option._id, version.revision), baseOnly ? null : version.outerItemId ?? undefined);
      }
    }
  }
  const allocations = [];
  for (const lot of lots) {
    const selected = selectedByLot.get(String(lot._id)) || [];
    const count = serials.length ? selected.length : quantity;
    if (lot.reservedQuantity > 0 || count > lot.onHandQuantity) {
      throw fail('The source lot has insufficient unreserved stock', 409, 'PACK_LOT_UNAVAILABLE');
    }
    // A fresh scan can only group loose or base-bagged units. Opening an
    // existing outer pack requires the operator to identify that physical lot.
    const baseBag = lot.packingKey?.startsWith('OPT-') ? outerByPackingKey.get(lot.packingKey) === null
      : lot.packingLabel === 'Plastic Bag' && lot.packagingComponents.length > 0;
    const hasOuter = lot.processStatus === 'PACKED' && !baseBag;
    if (hasOuter !== input.repack || (input.repack && !sourceLotNo)) {
      throw fail(input.repack ? 'Select an existing outer pack by its source lot number'
        : 'To open a closed pack, select Replace an existing outer pack and enter its lot number', 409, 'PACK_SOURCE_MISMATCH');
    }
    const sharedBag = baseBag && lot.packagingComponents.reduce((sum, row) => sum + row.quantity, 0) < 1 - EPSILON;
    if ((hasOuter || sharedBag) && count !== lot.onHandQuantity) {
      throw fail('Repack all remaining contents of the existing pack together', 409, 'PACK_CONTENTS_INCOMPLETE');
    }
    if (!input.repack && lot.packingKey === input.outputPackingKey) {
      throw fail('These units are already in the selected approved packing', 409, 'PACK_ALREADY_CLOSED');
    }
    let catchQuantity = lot.onHandCatchQuantity == null ? null
      : roundQuantity(lot.onHandCatchQuantity * count / lot.onHandQuantity);
    if (serials.length && item.catchMode !== 'NONE' && item.catchUom) {
      const live = await readLiveRolls(companyId, lot._id, session);
      if (selected.some(row => row.catchUom !== item.catchUom || !(row.catchQuantity > 0))
        || !untrackedRollStock(lot, live, item.catchUom).valid) {
        throw fail('Reconcile the lot quantity and individual serial weights before packing', 409, 'PACK_LOT_WEIGHT_MISMATCH');
      }
      catchQuantity = roundQuantity(selected.reduce((total, row) => total + row.catchQuantity, 0));
    }
    allocations.push(await debitIssueLot(companyId, item, input, lot, count, catchQuantity, session, serials.length > 0));
  }
  return { allocations, serialIds: serials.map(row => row._id), lots, outerByPackingKey };
}

async function innerPackingComponents(companyId, itemId, session) {
  const recipe = await ManufacturingRecipe.findOne(effectiveRecipeFilter(companyId, itemId)).select('basisQuantity components').session(session).lean();
  if (!recipe) throw fail('An active effective BOM is required to pack loose stock', 409, 'PACK_BOM_REQUIRED');
  const lines = recipe.components.filter(row => row.stage === 'PACKING');
  const bags = await ItemMaster.find({ companyId, _id: { $in: lines.map(row => row.itemId) } })
    .populate({ path: 'familyId', select: 'code', match: { companyId } })
    .populate({ path: 'itemClassId', select: 'code', match: { companyId } }).session(session).lean();
  const eligible = new Set(eligibleGatewayPlasticBagItems(bags).map(row => String(row._id)));
  if (bags.some(row => row.familyId?.code === 'PLASTIC_BAG' && !eligible.has(String(row._id)))) {
    throw fail('The BOM references a plastic bag that is no longer available for packing', 409, 'PACK_BASE_BAG_INVALID');
  }
  return lines.filter(row => eligible.has(String(row.itemId))).map(row => ({
    itemId: row.itemId, quantity: row.quantity / recipe.basisQuantity, uom: 'nos',
  }));
}

function addPackComponent(totals, itemId, quantity) {
  const key = String(itemId);
  totals.set(key, roundQuantity((totals.get(key) || 0) + quantity));
}

async function packMaterials(companyId, item, option, contents, session) {
  const toIssue = new Map();
  const contentsByMaterial = new Map();
  const isBlanket = await ItemFamily.exists({ companyId, _id: item.familyId, code: 'BLANKET' }).session(session);
  const bagFamily = await ItemFamily.findOne({ companyId, code: 'PLASTIC_BAG' }).select('_id').session(session).lean();
  const componentIds = contents.lots.flatMap(lot => (lot.packagingComponents || []).map(row => row.itemId));
  const bagIds = bagFamily && componentIds.length ? await ItemMaster.distinct('_id', {
    companyId, _id: { $in: componentIds }, familyId: bagFamily._id,
  }).session(session) : [];
  const existingBags = new Set(bagIds.map(String));
  let looseBagComponents;
  for (const [index, lot] of contents.lots.entries()) {
    const quantity = contents.allocations[index].quantity;
    const packed = Boolean(lot.packingKey) || lot.processStatus === 'PACKED';
    let inner;
    if (packed) {
      // Carry the actual inner material from the source lot, including older
      // sizes that differ from today's BOM. Discarded outer stock gets no credit.
      const components = lot.packagingComponents || [];
      inner = components.filter(row => existingBags.has(String(row.itemId)));
      const outerId = contents.outerByPackingKey.get(lot.packingKey);
      const outerBag = outerId && inner.find(row => String(row.itemId) === String(outerId));
      if (outerBag) {
        // Component quantities are per finished unit. Recover the actual original
        // pack count, even after a short pack or a round-trip warehouse transfer.
        const closure = await InventoryTransaction.findOne({ companyId, idempotencyKey: `approved-pack:${lot.lotNo.slice(3)}` })
          .select('entries.direction entries.quantity').session(session).lean();
        const packedUnits = closure?.entries.find(entry => entry.direction === 'IN')?.quantity;
        if (!(packedUnits > 0) || outerBag.quantity < 1 / packedUnits - EPSILON) {
          throw fail('The original packing record is missing its outer bag or pack count.', 409, 'PACK_SOURCE_MISMATCH');
        }
        const retained = outerBag.quantity - 1 / packedUnits;
        inner = inner.filter(row => row !== outerBag);
        if (retained > EPSILON) inner.push({ ...outerBag, quantity: retained });
      }
    } else {
      looseBagComponents ??= await innerPackingComponents(companyId, item._id, session);
      inner = looseBagComponents;
      for (const row of inner) addPackComponent(toIssue, row.itemId, quantity * row.quantity);
    }
    const bagsPerUnit = inner.reduce((sum, row) => sum + row.quantity, 0);
    if (isBlanket && Math.abs(bagsPerUnit - 1) > 0.000001) {
      throw fail(packed ? 'The source lot does not document one inner plastic bag per unit. Reconcile its packing record.'
        : 'Set one plastic bag per unit at the PACKING stage of the active BOM.', 409, 'PACK_BASE_BAG_REQUIRED');
    }
    if (option.baseOnly && bagsPerUnit <= 0) {
      throw fail('Plastic bag only requires a documented inner plastic bag on the source lot or its BOM.', 409, 'PACK_BASE_BAG_REQUIRED');
    }
    if (option.baseOnly && option.packingItemId && inner.some(row => String(row.itemId) !== String(option.packingItemId))) {
      throw fail('The selected plastic bag SKU differs from the bag recorded on this stock or its BOM.', 409, 'PACK_BASE_BAG_MISMATCH');
    }
    for (const row of inner) addPackComponent(contentsByMaterial, row.itemId, row.quantity * quantity);
  }
  // BOM rates are per finished unit. A short closing pack still consumes a
  // whole physical bag (e.g. three loose strips each at one tenth of a bag).
  for (const [materialId, count] of toIssue) {
    if (isBlanket && !Number.isInteger(count)) throw fail(
      'The Blanket BOM must identify a whole plastic bag SKU for each roll', 409, 'PACK_BASE_BAG_INVALID');
    const wholeBags = Math.ceil(roundQuantity(count));
    addPackComponent(contentsByMaterial, materialId, wholeBags - count);
    toIssue.set(materialId, wholeBags);
  }
  if (option.outerItemId) {
    addPackComponent(toIssue, option.outerItemId, 1);
    addPackComponent(contentsByMaterial, option.outerItemId, 1);
  }
  return { toIssue, contentsByMaterial };
}

function normalizeApprovedPackingRequest(input, { preserveSerialOrder = false } = {}) {
  const packNo = normalizeCode(input.packNo);
  if (!/^[A-Z0-9][A-Z0-9./_-]{0,79}$/.test(packNo)) {
    throw fail('Enter the unique reference printed or written on this physical pack (up to 80 characters)', 400, 'PACK_REFERENCE_REQUIRED');
  }
  const quantity = Number(input.quantity);
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw fail('Enter the actual whole-unit count in the pack', 400, 'PACK_COUNT_REQUIRED');
  if (input.serialNos != null && (!Array.isArray(input.serialNos) || input.serialNos.some(value => typeof value !== 'string'))) {
    throw fail('Provide the serial numbers as a list of scanned codes', 400, 'PACK_SERIALS_REQUIRED');
  }
  const serialNos = (input.serialNos || []).map(id => id.trim());
  if (!preserveSerialOrder) serialNos.sort();
  const sourceLotNo = normalizeCode(input.sourceLotNo);
  const destinationBin = normalizeOptional(input.destinationBin);
  const packagingWarehouseId = input.packagingWarehouseId || input.warehouseId;
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify([
    String(input.itemId), String(input.optionId), Number(input.revision), String(input.warehouseId),
    String(packagingWarehouseId), sourceLotNo, destinationBin, input.repack === true, quantity, serialNos,
  ])).digest('hex');
  return { ...input, packNo, quantity, serialNos, sourceLotNo, destinationBin, packagingWarehouseId, fingerprint,
    idempotencyKey: `approved-pack:${packNo}` };
}

async function postApprovedPackingInSession(companyId, actorId, input, option, session, { gatewaySelection, item } = {}) {
  const { packNo, quantity, serialNos, sourceLotNo, destinationBin, packagingWarehouseId, fingerprint, idempotencyKey } = input;
  if (gatewaySelection && (option.baseOnly || !option.outerItemId || quantity !== option.unitsPerPack
    || option.choiceCode !== gatewaySelection.choiceCode
    || String(option.outerItemId) !== String(gatewaySelection.packingItemId))) {
    throw fail('The HMI group does not match the approved outer material and full pack size.', 409, 'PACKING_OPTION_STALE');
  }
  if (quantity > option.unitsPerPack) throw fail('Actual unit count exceeds this approved packing capacity', 400, 'PACK_CAPACITY_EXCEEDED');
  item ??= await loadContext(companyId, input.itemId, input.warehouseId, session);
  const lotNo = `PK-${packNo}`;
  if (await InventoryLot.exists({ companyId, itemId: item._id, warehouseId: input.warehouseId, lotNo }).session(session)) {
    throw fail('This pack number is already in use as a stock lot', 409, 'PACK_REFERENCE_IN_USE');
  }
  const source = { itemId: item._id, warehouseId: input.warehouseId, sourceLotNo, outputPackingKey: approvedPackingKey(option._id, option.revision), repack: input.repack === true, quantity, serialNos,
    requireMatchingPacking: !gatewaySelection };
  const contents = await allocatePackContents(companyId, item, source, quantity, session);
  const issue = await issueLine(companyId, source, session, { updateAccounting: false, allocatedContents: contents });
  // Packing moves the actual lot contents within the same SKU. Carry their
  // physical cost and capitalize only the newly issued packaging.
  issue.value = roundMoney(contents.allocations.reduce((sum, allocation) => sum + allocation.value, 0));
  issue.unitCost = roundMoney(issue.value / quantity);
  const bins = new Set(contents.lots.map(lot => lot.bin || null));
  if (bins.size > 1 && !destinationBin) throw fail('Enter the destination bin for this pack from multiple bins', 400, 'PACK_DESTINATION_BIN_REQUIRED');
  const { toIssue, contentsByMaterial } = await packMaterials(companyId, item, option, contents, session);
  const entries = [issue];
  let packagingValue = 0;
  for (const [materialId, count] of toIssue) {
    const entry = await issueLine(companyId, { itemId: materialId, warehouseId: packagingWarehouseId, quantity: count,
      referenceType: 'APPROVED_PACKING', referenceId: packNo }, session);
    entries.push(entry);
    packagingValue = roundMoney(packagingValue + entry.value);
  }
  const campaigns = new Set(contents.lots.map(lot => String(lot.campaignId || '')));
  const expires = contents.lots.map(lot => lot.expiresAt).filter(Boolean).sort((a, b) => a - b);
  const receipt = await receiptLine(companyId, {
    itemId: item._id, warehouseId: input.warehouseId, quantity, catchQuantity: issue.catchQuantity,
    allowMissingCatchQuantity: issue.catchQuantity == null, lotNo,
    bin: destinationBin || contents.lots[0].bin, campaignId: campaigns.size === 1 ? contents.lots[0].campaignId : null,
    expiresAt: expires[0], parentLotIds: contents.allocations.map(row => row.lotId),
    unitCost: (issue.value + packagingValue) / quantity, processStatus: 'PACKED',
    sourceType: 'APPROVED_PACKING', sourceId: packNo,
  }, session, { updateAccounting: false, skipSerials: true, gatewayPacking: {
    packingKey: approvedPackingKey(option._id, option.revision),
    packingLabel: `${option.label} · ${option.unitsPerPack} ${item.baseUom}/pack`,
    packagingComponents: [...contentsByMaterial].map(([itemId, count]) => ({ itemId, quantity: count / quantity, uom: 'nos' })),
  } });
  if (contents.serialIds.length) {
    const moved = await InventorySerial.updateMany({ companyId, _id: { $in: contents.serialIds }, state: 'AVAILABLE',
      lotId: { $in: contents.allocations.map(row => row.lotId) } }, {
      $set: { lotId: receipt.lotId, bin: receipt.bin }, $inc: { __v: 1 },
    }, { session });
    if (moved.matchedCount !== quantity) throw fail('The selected units changed while packing', 409, 'PACK_SERIAL_CONFLICT');
    receipt.serialIds = contents.serialIds;
  }
  if (packagingValue) await addAccountingValue(companyId, item._id, 0, packagingValue, session);
  const transaction = await createPostedTransaction(companyId, actorId, {
    type: 'CONVERSION', idempotencyKey, referenceType: 'APPROVED_PACKING', referenceId: packNo,
  }, [...entries, receipt], session, { packing: {
    optionId: option._id, revision: option.revision, label: option.label, choiceCode: option.choiceCode,
    packingItemId: option.packingItemId, baseOnly: option.baseOnly,
    unitsPerPack: option.unitsPerPack, outerItemId: option.outerItemId, fingerprint,
  } });
  if (gatewaySelection) await gatewaySelection.markClosed(transaction._id, session);
  return transaction;
}

export async function postApprovedPacking(companyId, actorId, input = {}, gatewaySelection) {
  const packing = normalizeApprovedPackingRequest(input);
  const result = await idempotentPost(companyId, packing.idempotencyKey, async session => {
    const option = await resolvePackingOption(companyId, input.itemId, input.optionId, input.revision, session,
      gatewaySelection?.hmiPackingType);
    return postApprovedPackingInSession(companyId, actorId, packing, option, session, { gatewaySelection });
  });
  if (result.transaction.packing?.fingerprint !== packing.fingerprint) throw fail(
    'This physical pack reference already has a different posting. Check its stock movement.', 409, 'PACK_REFERENCE_IN_USE');
  return result;
}

export async function postApprovedPackingBatch(companyId, actorId, input = {}) {
  const count = Array.isArray(input?.serialNos) ? input.serialNos.length : 0;
  if (count < 1 || count > 30 || (input.quantity !== undefined && Number(input.quantity) !== count)) {
    throw fail('Scan 1 to 30 rolls and confirm the full selection', 400, 'PACK_SERIALS_REQUIRED');
  }
  const batch = normalizeApprovedPackingRequest({ ...input, quantity: count }, { preserveSerialOrder: true });
  if (!batch.serialNos.every(isValidInventorySerial) || new Set(batch.serialNos).size !== count) {
    throw fail('Scan a different valid serial for each roll', 400, 'PACK_SERIALS_REQUIRED');
  }
  const auditFilter = { companyId, batchNo: batch.packNo };
  const referenceConflict = () => fail('This packing reference is already in use. Check the previous packing or enter a different reference.',
    409, 'PACK_REFERENCE_IN_USE');
  const result = (audit, duplicate) => {
    if (audit.fingerprint !== batch.fingerprint) throw referenceConflict();
    return { quantity: audit.quantity, packs: audit.packs, duplicate };
  };
  try {
    return await runTransaction(async session => {
      const prior = await ApprovedPackingBatch.findOne(auditFilter).session(session).lean();
      if (prior) return result(prior, true);
      const option = await resolvePackingOption(companyId, batch.itemId, batch.optionId, batch.revision, session);
      if (!Number.isSafeInteger(option.unitsPerPack) || option.unitsPerPack < 1) {
        throw fail('This packing option does not have a valid pack capacity', 409, 'PACKING_OPTION_STALE');
      }
      const item = await loadContext(companyId, batch.itemId, batch.warehouseId, session);
      if (!serialTracked(item) || !await ItemFamily.exists({ companyId, _id: item.familyId, code: 'BLANKET' }).session(session)) {
        throw fail('Batch packing is available for serialized Blanket rolls', 400, 'PACK_BATCH_ITEM_UNSUPPORTED');
      }

      const split = count > option.unitsPerPack;
      if (split && batch.repack === true) {
        throw fail('An existing outer pack must be replaced as a whole. Choose a pack that fits all its rolls.', 409, 'PACK_CONTENTS_INCOMPLETE');
      }
      if (split && batch.packNo.length > 77) {
        throw fail('Use a reference of up to 77 characters so each new pack can have its own number', 400, 'PACK_REFERENCE_REQUIRED');
      }
      // Check SKU, warehouse, availability, reservations, and current packing
      // for the whole selection before issuing materials for any physical pack.
      const { lots } = await readPackSources(companyId, item, { ...batch, requireMatchingPacking: true }, count, session);
      if (lots.some(lot => lot.reservedQuantity > 0)) {
        throw fail('The source lot has insufficient unreserved stock', 409, 'PACK_LOT_UNAVAILABLE');
      }

      const packs = [];
      for (let i = 0; i < count; i += option.unitsPerPack) {
        const serialNos = batch.serialNos.slice(i, i + option.unitsPerPack);
        const packNo = split ? `${batch.packNo}-${String(packs.length + 1).padStart(2, '0')}` : batch.packNo;
        const packing = normalizeApprovedPackingRequest({ ...batch, packNo, quantity: serialNos.length, serialNos });
        if (await findExisting(companyId, packing.idempotencyKey, session)) throw referenceConflict();
        const transaction = await postApprovedPackingInSession(companyId, actorId, packing, option, session, { item });
        const output = transaction.entries.find(row => row.direction === 'IN');
        packs.push({ packNo, lotNo: output.lotNo, quantity: output.quantity, serialNos });
      }
      await ApprovedPackingBatch.create([{ ...auditFilter, fingerprint: batch.fingerprint, quantity: count, actorId, packs }], { session });
      return result({ fingerprint: batch.fingerprint, quantity: count, packs }, false);
    });
  } catch (error) {
    if (error?.code === 11000) {
      const prior = await ApprovedPackingBatch.findOne(auditFilter).lean();
      if (prior) return result(prior, true);
      if (error.keyPattern?.idempotencyKey || error.keyPattern?.lotNo) throw referenceConflict();
    }
    throw error;
  }
}

export async function postBlanketPacking(companyId, actorId, input = {}) {
  return idempotentPost(companyId, input.idempotencyKey, async session => {
    objectId(input.itemId, 'itemId');
    objectId(input.warehouseId, 'warehouseId');
    const quantity = positive(input.quantity, 'quantity');
    if (await ItemPackingOption.exists({ companyId, itemId: input.itemId }).session(session)) {
      throw fail('Use an approved packing option for this item', 409, 'APPROVED_PACKING_REQUIRED');
    }
    const packingLabel = String(input.packingLabel || '').replace(/\s+/g, ' ').trim();
    if (!packingLabel || packingLabel.length > 180) {
      throw fail(
        'Packing name is required and must not exceed 180 characters',
        400,
        'PACKING_LABEL_REQUIRED',
      );
    }
    if (!Array.isArray(input.packaging) || !input.packaging.length) {
      throw fail(
        'Select at least one packaging material',
        400,
        'PACKAGING_COMPONENT_REQUIRED',
      );
    }

    const [blanket, family] = await Promise.all([
      loadContext(companyId, input.itemId, input.warehouseId, session),
      ItemFamily.findOne({ companyId, code: 'BLANKET', status: 'active' })
        .session(session).select('_id').lean(),
    ]);
    if (!blanket || !family || String(blanket.familyId) !== String(family._id)) {
      throw fail('Selected Item is not an active Blanket Item', 409, 'NOT_A_BLANKET_ITEM');
    }
    enforceWholeUnit(blanket, quantity);

    const grouped = new Map();
    for (const row of input.packaging) {
      objectId(row.itemId, 'packaging.itemId');
      const quantityPerUnit = positive(
        row.quantityPerUnit ?? row.quantity,
        'packaging.quantityPerUnit',
      );
      const key = String(row.itemId);
      grouped.set(key, roundQuantity((grouped.get(key) || 0) + quantityPerUnit));
    }
    const componentIds = [...grouped.keys()];
    const componentItems = await ItemMaster.find({
      _id: { $in: componentIds },
      companyId,
      status: 'active',
      'capabilities.inventory': true,
      'capabilities.consumable': true,
    }).populate('itemClassId', 'code').session(session).lean();
    if (
      componentItems.length !== componentIds.length
      || componentItems.some(item => item.itemClassId?.code !== 'PACKAGING')
    ) {
      throw fail(
        'Every packing component must be an active Packaging Material Item',
        409,
        'INVALID_PACKAGING_COMPONENT',
      );
    }
    const componentById = new Map(componentItems.map(item => [String(item._id), item]));
    const normalizedComponents = componentIds
      .map(itemId => ({
        itemId,
        quantity: grouped.get(itemId),
        uom: componentById.get(itemId).baseUom,
      }))
      .sort((left, right) => String(left.itemId).localeCompare(String(right.itemId)));
    const packingKey = `PACK-${crypto.createHash('sha256')
      .update(`${packingLabel.toLowerCase()}|${normalizedComponents
        .map(row => `${row.itemId}:${row.quantity}`).join('|')}`)
      .digest('hex').slice(0, 20).toUpperCase()}`;

    const fromPackingKey = normalizeCode(input.fromPackingKey) || 'UNPACKED';
    const blanketIssue = await issueLine(companyId, {
      itemId: blanket._id,
      warehouseId: input.warehouseId,
      bin: input.bin,
      quantity,
      qualityStatus: 'AVAILABLE',
      processStatus: fromPackingKey === 'UNPACKED' ? 'AVAILABLE' : 'PACKED',
      packingKey: fromPackingKey,
      lotNo: input.fromLotNo,
    }, session, { updateAccounting: false });
    if (blanketIssue.allocations.length > 1) {
      const sourceLots = await InventoryLot.find({ companyId, itemId: blanket._id,
        _id: { $in: blanketIssue.allocations.map(allocation => allocation.lotId) } })
        .select('packingKey packingLabel packagingComponents processStatus').session(session).lean();
      if (sourceLots.length !== blanketIssue.allocations.length || !oneStockBatch(sourceLots.map(stockPackingIdentity))) {
        throw fail('Select one SKU and source packing for this pack.', 409, 'PACK_MIXED_SOURCE');
      }
    }
    const entries = [blanketIssue];
    for (const component of normalizedComponents) {
      entries.push(await issueLine(companyId, {
        itemId: component.itemId,
        warehouseId: input.packagingWarehouseId || input.warehouseId,
        quantity: roundQuantity(component.quantity * quantity),
        qualityStatus: 'AVAILABLE',
      }, session));
    }
    const packagingValue = roundMoney(entries
      .slice(1)
      .reduce((total, entry) => total + Number(entry.value || 0), 0));
    const outputValue = roundMoney(Number(blanketIssue.value || 0) + packagingValue);
    const packedLotNo = normalizeCode(input.outputLotNo)
      || `${blanket.sku}-PK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const packedReceipt = await receiptLine(companyId, {
      itemId: blanket._id,
      warehouseId: input.warehouseId,
      bin: input.bin,
      quantity,
      catchQuantity: blanketIssue.catchQuantity,
      allowMissingCatchQuantity: blanketIssue.catchQuantity === null,
      lotNo: packedLotNo,
      unitCost: outputValue / quantity,
      qualityStatus: 'AVAILABLE',
      processStatus: 'PACKED',
      sourceType: 'BLANKET_PACKING',
      sourceId: input.referenceId || null,
      parentLotIds: blanketIssue.allocations.map(allocation => allocation.lotId),
    }, session, { updateAccounting: false, skipSerials: true });
    await InventoryLot.updateOne(
      { _id: packedReceipt.lotId, companyId },
      {
        $set: {
          packingLabel,
          packingKey,
          packagingComponents: normalizedComponents,
        },
      },
      { session },
    );
    if (packagingValue > 0) {
      await addAccountingValue(companyId, blanket._id, 0, packagingValue, session);
    }
    entries.push(packedReceipt);
    return createPostedTransaction(companyId, actorId, {
      ...input,
      type: 'CONVERSION',
      referenceType: input.referenceType || 'BLANKET_PACKING',
      referenceId: input.referenceId || packedLotNo,
    }, entries, session);
  });
}

const PROCESS_TRANSITIONS = Object.freeze({
  AVAILABLE: ['REJECTED'],
  DRAWN: ['DRYING'],
  DRYING: ['DRIED_AWAITING_QC'],
  DRIED_AWAITING_QC: ['EDGED', 'REJECTED'],
  EDGED: ['PACKED', 'REJECTED'],
  PACKED: ['REJECTED'],
});

export async function transitionLotProcess(companyId, actorId, input = {}) {
  return idempotentPost(companyId, input.idempotencyKey, async session => {
    objectId(input.lotId, 'lotId');
    const lot = await InventoryLot.findOne({
      _id: input.lotId,
      companyId,
      status: 'OPEN',
      onHandQuantity: { $gt: 0 },
    }).session(session);
    if (!lot) throw fail('Open inventory lot was not found', 404, 'INVENTORY_LOT_NOT_FOUND');
    return transitionLoadedLot(companyId, actorId, input, lot, session);
  });
}

async function transitionLoadedLot(companyId, actorId, input, lot, session) {
    const toProcessStatus = normalizeCode(input.toProcessStatus);
    if (!(PROCESS_TRANSITIONS[lot.processStatus] || []).includes(toProcessStatus)) {
      throw fail(
        `Invalid process transition: ${lot.processStatus} → ${toProcessStatus}`,
        409,
        'INVALID_PROCESS_TRANSITION',
      );
    }
    const toQualityStatus = normalizeCode(input.toQualityStatus)
      || (toProcessStatus === 'REJECTED' ? 'REJECTED' : lot.qualityStatus);
    if (lot.qualityStatus === 'REJECTED' && toQualityStatus === 'AVAILABLE') {
      throw fail('Rejected material cannot return to accepted stock', 409, 'QUALITY_UPGRADE_NOT_ALLOWED');
    }
    if (['EDGED', 'PACKED'].includes(toProcessStatus) && toQualityStatus !== 'AVAILABLE') {
      throw fail(
        `${toProcessStatus} stock must pass quality inspection first`,
        409,
        'QUALITY_GATE_REQUIRED',
      );
    }
    const item = await ItemMaster.findById(lot.itemId).session(session).lean();
    if (!item) throw fail('Lot Item was not found', 409, 'INVENTORY_ITEM_NOT_FOUND');
    const entries = await moveLotQuality(companyId, item, lot, toQualityStatus, toProcessStatus, session);
    return createPostedTransaction(companyId, actorId, { ...input, type: 'QUALITY_CHANGE' }, entries, session);
}

async function moveLotQuality(companyId, item, lot, toQualityStatus, toProcessStatus, session, serialIds = []) {
    const quantity = lot.onHandQuantity;
    const catchQuantity = lot.onHandCatchQuantity;
    const fromProcessStatus = lot.processStatus;
    const fromQualityStatus = lot.qualityStatus;
    await applyBalance({
      companyId,
      item,
      warehouseId: lot.warehouseId,
      bin: lot.bin,
      lot,
      qualityStatus: lot.qualityStatus,
      processStatus: lot.processStatus,
      quantityDelta: -quantity,
      catchDelta: catchQuantity === null ? null : -catchQuantity,
      session,
    });
    lot.processStatus = toProcessStatus;
    lot.qualityStatus = toQualityStatus;
    await lot.save({ session });
    await applyBalance({
      companyId,
      item,
      warehouseId: lot.warehouseId,
      bin: lot.bin,
      lot,
      qualityStatus: lot.qualityStatus,
      processStatus: lot.processStatus,
      quantityDelta: quantity,
      catchDelta: catchQuantity,
      session,
    });
    const common = {
      itemId: item._id,
      warehouseId: lot.warehouseId,
      bin: lot.bin,
      quantity,
      catchQuantity,
      baseUom: item.baseUom,
      catchUom: item.catchUom || null,
      unitCost: lot.unitCost,
      value: lot.remainingValue,
      lotId: lot._id,
      lotNo: lot.lotNo,
      allocations: [],
      serialIds,
    };
    return [
      {
        ...common,
        direction: 'OUT',
        qualityStatus: fromQualityStatus,
        processStatus: fromProcessStatus,
      },
      {
        ...common,
        direction: 'IN',
        qualityStatus: toQualityStatus,
        processStatus: toProcessStatus,
      },
    ];
}

// Called only after the company-scoped serial, lot and dispatch checks in the
// Blanket workflow. Separate serials and lots are changed in the same session.
export async function postBlanketSerialQualityInSession(companyId, actorId, rows, input, session) {
  const serialQuality = { hold: 'HOLD', release: 'ACCEPTED', reject: 'REJECTED' }[input.action];
  const lotQuality = serialQuality === 'ACCEPTED' ? 'AVAILABLE' : serialQuality;
  if (!session?.inTransaction() || !serialQuality || !rows.length) {
    throw fail('Invalid Blanket stock quality transaction', 500, 'BLANKET_QUALITY_TRANSACTION_REQUIRED');
  }
  const entries = [];
  for (const { serial, item, lot } of rows) {
    serial.qualityStatus = serialQuality;
    await serial.save({ session });
    entries.push(...await moveLotQuality(companyId, item, lot, lotQuality,
      serialQuality === 'REJECTED' ? 'REJECTED' : lot.processStatus, session, [serial._id]));
  }
  return createPostedTransaction(companyId, actorId, {
    ...input, note: input.reason, type: 'QUALITY_CHANGE', referenceType: 'BLANKET_STOCK_ACTION',
  }, entries, session);
}

function rollRejectionReason(serial, lot) {
  if (serial.state !== 'AVAILABLE' || serial.qualityStatus !== 'ACCEPTED') {
    return 'Only an available, accepted roll can be rejected here.';
  }
  if (!lot || lot.status !== 'OPEN' || lot.qualityStatus !== 'AVAILABLE' || !(PROCESS_TRANSITIONS[lot.processStatus] || []).includes('REJECTED')) {
    return 'The linked stock lot is not eligible for rejection.';
  }
  if (lot.originalQuantity !== 1 || lot.onHandQuantity !== 1 || Number(lot.reservedQuantity || 0) !== 0
    || serial.baseQuantity !== 1 || String(lot.warehouseId) !== String(serial.warehouseId)) {
    return 'Rejecting a roll here requires its own unreserved one-roll lot. Contact inventory control for other lots.';
  }
  return null;
}

async function activeRollDispatch(companyId, serialId, session = null) {
  // Also recognize older orders that do not have a separate claim document.
  const claim = await DispatchSerialClaim.exists({ companyId, _id: serialId }).session(session);
  return claim || await DispatchOrder.exists({ companyId, status: 'ASSIGNED', 'scans.serialId': serialId }).session(session);
}

export async function rejectScannedRoll(companyId, actorId, { serialNo, note } = {}) {
  const normalized = String(serialNo || '').trim();
  if (!isValidInventorySerial(normalized)) throw fail('Serial number is invalid', 404, 'SERIAL_NOT_FOUND');
  const idempotencyKey = `scanned-roll-quality-reject:${normalized}`;
  return idempotentPost(companyId, idempotencyKey, async session => {
    const serial = await InventorySerial.findOne({ companyId, serialNo: normalized }).session(session);
    if (!serial) throw fail('Serial number was not found', 404, 'SERIAL_NOT_FOUND');
    const lot = await InventoryLot.findOne({ _id: serial.lotId, companyId, itemId: serial.itemId }).session(session);
    const reason = rollRejectionReason(serial, lot);
    if (reason) throw fail(reason, 409, 'SCANNED_ROLL_REJECTION_UNAVAILABLE');
    if (await InventorySerial.exists({ companyId, lotId: serial.lotId, _id: { $ne: serial._id } }).session(session)) {
      throw fail('This lot contains other serials. No stock was changed.', 409, 'SCANNED_ROLL_REJECTION_UNAVAILABLE');
    }
    if (await activeRollDispatch(companyId, serial._id, session)) {
      throw fail('Remove this roll from dispatch before rejecting it.', 409, 'SCANNED_ROLL_DISPATCH_RESERVED');
    }
    serial.qualityStatus = 'REJECTED';
    await serial.save({ session });
    return transitionLoadedLot(companyId, actorId, {
      idempotencyKey,
      note: typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : 'Single roll rejected from barcode lookup',
      referenceType: 'INVENTORY_SERIAL', referenceId: normalized,
      toProcessStatus: 'REJECTED', toQualityStatus: 'REJECTED',
    }, lot, session);
  });
}

export async function listStock(companyId, query = {}) {
  const limit = listLimit(query.limit);
  const filter = { companyId };
  const choppingLots = query.view === 'chopping-lots';
  if (choppingLots && query.afterBalanceId) {
    objectId(query.afterBalanceId, 'afterBalanceId');
    filter._id = { $lt: query.afterBalanceId };
  }
  const itemFilter = stockItemFilters(query);
  if (query.familyCode) {
    const family = await ItemFamily.findOne({ companyId, code: normalizeCode(query.familyCode) }).select('_id').lean();
    if (!family) return [];
    itemFilter.familyId = family._id;
  }
  const hasItemFilters = Object.keys(itemFilter).length > 0;
  if (query.itemId) {
    if (hasItemFilters && (!mongoose.isValidObjectId(query.itemId) || !await ItemMaster.exists({
      ...itemFilter, companyId, _id: query.itemId,
    }))) return [];
    filter.itemId = query.itemId;
  } else if (hasItemFilters) {
    const itemIds = await ItemMaster.distinct('_id', { companyId, ...itemFilter });
    if (!itemIds.length) return [];
    filter.itemId = { $in: itemIds };
  }
  if (query.warehouseId) filter.warehouseId = query.warehouseId;
  if (query.qualityStatus) filter.qualityStatus = normalizeCode(query.qualityStatus);
  if (query.positiveOnly !== 'false') filter.onHand = { $gt: 0 };
  if (query.view === 'packing-options') {
    const rows = await InventoryBalance.find(filter)
      .select('itemId warehouseId lotId baseUom available')
      .populate('itemId warehouseId', '_id')
      .populate('lotId', 'packingLabel packingKey')
      .sort({ updatedAt: -1, _id: -1 })
      .limit(limit)
      .lean();
    return rows.map(row => ({ ...row, available: roundQuantity(row.available) }));
  }
  const request = InventoryBalance.find(filter).populate('warehouseId', 'code name');
  if (query.view === 'lot-picker' || choppingLots) {
    // A lot selector needs identity, product specs, and condition only.
    // Posting still checks the current quantities/weights in its transaction.
    request.select('itemId warehouseId lotId bin qualityStatus processStatus')
      .populate({
        path: 'itemId',
        select: 'sku name attributes baseUom catchUom familyId',
        populate: { path: 'familyId', select: 'code name' },
      })
      .populate('lotId', 'lotNo');
    if (choppingLots) request.select('onHand available reserved baseUom');
  } else if (query.view === 'control') {
    // The stock dashboard needs specifications and the reject-action lot ID,
    // but not valuation, packaging-component details, or extra relations.
    request.select('itemId warehouseId lotId bin qualityStatus processStatus onHand available reserved baseUom catchOnHand catchUom')
      .populate('itemId', 'sku name attributes')
      .populate('lotId', 'lotNo packingLabel');
  } else {
    request.populate({
      path: 'itemId',
      select: 'sku name attributes baseUom catchUom familyId itemClassId',
      populate: { path: 'familyId', select: 'code name' },
    })
    .populate({
      path: 'lotId',
      select: 'lotNo receivedAt expiresAt unitCost supplierLotNo packingLabel packingKey packagingComponents',
      populate: { path: 'packagingComponents.itemId', select: 'sku name baseUom' },
    });
  }
  const rows = await request
    .sort(choppingLots ? { _id: -1 } : { updatedAt: -1, _id: -1 })
    .limit(limit)
    .lean();
  if (query.view === 'lot-picker' || choppingLots) return rows;
  return rows.map(row => ({
    ...row,
    onHand: roundQuantity(row.onHand),
    available: roundQuantity(row.available),
    reserved: roundQuantity(row.reserved || 0),
    catchOnHand: row.catchOnHand === null || row.catchOnHand === undefined
      ? null
      : Number(Number(row.catchOnHand).toFixed(3)),
  }));
}

const rollSpecificationCodes = {
  temperature: 'classification_temperature',
  density: 'density',
  length: 'length',
  width: 'width',
  thickness: 'thickness',
};

function stockSpecifications(attributes = []) {
  const byCode = new Map(attributes.map(attribute => [attribute.code, attribute]));
  return Object.fromEntries(Object.entries(rollSpecificationCodes).map(([field, code]) => {
    const attribute = byCode.get(code);
    const value = Number(attribute?.valueNumber ?? attribute?.normalizedValue ?? attribute?.valueString);
    return [field, Number.isFinite(value) && value > 0 ? value : null];
  }));
}

export async function listRollStockTotals(company) {
  objectId(company, 'companyId');
  const companyId = new mongoose.Types.ObjectId(String(company));
  const itemTotals = await InventoryBalance.aggregate([
    { $match: { companyId, baseUom: { $in: ['roll', 'rolls'] }, onHand: { $gt: 0 } } },
    { $group: { _id: '$itemId', onHand: { $sum: '$onHand' } } },
    { $lookup: {
      from: ItemMaster.collection.name,
      localField: '_id',
      foreignField: '_id',
      as: 'items',
      pipeline: [{ $match: { companyId } }, { $project: { _id: 0, attributes: 1 } }],
    } },
  ]);

  const groups = new Map();
  let totalRolls = 0;
  let unspecifiedRolls = 0;
  for (const { items, onHand } of itemTotals) {
    totalRolls += onHand;
    const specifications = stockSpecifications(items[0]?.attributes);
    const values = Object.values(specifications);
    if (values.includes(null)) {
      unspecifiedRolls += onHand;
      continue;
    }
    const key = values.join(':');
    const group = groups.get(key) || { ...specifications, onHand: 0 };
    group.onHand += onHand;
    groups.set(key, group);
  }

  return {
    totalRolls: roundQuantity(totalRolls),
    unspecifiedRolls: roundQuantity(unspecifiedRolls),
    groups: [...groups.values()]
      .sort((a, b) => a.temperature - b.temperature || a.density - b.density
        || a.length - b.length || a.width - b.width || a.thickness - b.thickness)
      .map(group => ({ ...group, onHand: roundQuantity(group.onHand) })),
  };
}

const stockPackingLabels = new Map([
  ['plastic bag', 'Plastic Bag'],
  ['plastic bags', 'Plastic Bag'],
  ['woven bag', 'Woven Bag'],
  ['woven bags', 'Woven Bag'],
  ['woven sack', 'Woven Bag'],
  ['woven sacks', 'Woven Bag'],
  ['box', 'Box'],
  ['boxes', 'Box'],
  ['carton', 'Box'],
  ['cartons', 'Box'],
  ['corrugated box', 'Box'],
  ['corrugated boxes', 'Box'],
  ['unpacked', 'Unpacked'],
]);

function stockPackingLabel({ packingLabel, unknownPacking }) {
  const label = normalizeOptional(packingLabel)?.replace(/\s+/g, ' ');
  if (!label) return unknownPacking ? 'Packing not recorded' : 'Unpacked';
  const key = label.toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
  return stockPackingLabels.get(key) || label;
}

export async function listStockCards(company) {
  objectId(company, 'companyId');
  const companyId = new mongoose.Types.ObjectId(String(company));
  const stock = await InventoryBalance.aggregate([
    { $match: { companyId, onHand: { $gt: 0 } } },
    { $set: { weightKg: { $switch: { branches: [
      { case: { $eq: ['$baseUom', 'kg'] }, then: '$onHand' },
      { case: { $and: [{ $eq: ['$catchUom', 'kg'] }, { $isNumber: '$catchOnHand' }, { $gt: ['$catchOnHand', 0] }] },
        then: '$catchOnHand' },
    ], default: null } } } },
    { $group: {
      _id: {
        itemId: '$itemId', lotId: '$lotId', unit: '$baseUom',
        rejected: { $and: [{ $eq: ['$qualityStatus', 'REJECTED'] }, { $eq: ['$processStatus', 'REJECTED'] }] },
      },
      onHand: { $sum: '$onHand' }, available: { $sum: '$available' }, reserved: { $sum: '$reserved' },
      weightKg: { $sum: '$weightKg' }, missingWeight: { $max: { $eq: ['$weightKg', null] } },
    } },
    { $lookup: {
      from: InventoryLot.collection.name, localField: '_id.lotId', foreignField: '_id', as: 'lot',
      pipeline: [{ $match: { companyId } }, { $project: { packingLabel: 1, packingKey: 1 } }],
    } },
    { $set: { lot: { $first: '$lot' } } },
    { $group: {
      _id: {
        itemId: '$_id.itemId', unit: '$_id.unit', rejected: '$_id.rejected', packingLabel: '$lot.packingLabel',
        unknownPacking: { $or: [
          { $eq: [{ $ifNull: ['$lot._id', null] }, null] },
          { $ne: [{ $ifNull: ['$lot.packingKey', null] }, null] },
        ] },
      },
      onHand: { $sum: '$onHand' }, available: { $sum: '$available' }, reserved: { $sum: '$reserved' },
      weightKg: { $sum: '$weightKg' }, missingWeight: { $max: '$missingWeight' },
    } },
    { $lookup: {
      from: ItemMaster.collection.name, localField: '_id.itemId', foreignField: '_id', as: 'item',
      pipeline: [
        { $match: { companyId } },
        { $project: { name: 1, sku: 1, status: 1, attributes: 1, itemClassId: 1, familyId: 1 } },
        { $lookup: {
          from: ItemClass.collection.name, localField: 'itemClassId', foreignField: '_id', as: 'category',
          pipeline: [{ $match: { companyId } }, { $project: { _id: 0, name: 1 } }],
        } },
        { $lookup: {
          from: ItemFamily.collection.name, localField: 'familyId', foreignField: '_id', as: 'family',
          pipeline: [{ $match: { companyId } }, { $project: { _id: 0, code: 1 } }],
        } },
      ],
    } },
    { $set: { item: { $first: '$item' } } },
  ]);

  const groups = new Map();
  for (const { _id, item, onHand, available, reserved, weightKg, missingWeight } of stock) {
    const baseUnit = String(_id.unit ?? '').trim().toLowerCase();
    const isRoll = ['roll', 'rolls'].includes(baseUnit);
    const familyCode = item?.family?.[0]?.code;
    // Manual and gateway NC receipts both use rejected Blanket balances. Legacy counted receipts use nos.
    const isNc = ['NC', 'NC_ROLL'].includes(familyCode)
      || (_id.rejected && (familyCode === 'BLANKET' || (isRoll && !familyCode)));
    const unit = isRoll || (isNc && baseUnit === 'nos') ? 'roll' : baseUnit;
    const categoryId = item?.itemClassId ? String(item.itemClassId) : null;
    const specifications = stockSpecifications(item?.attributes);
    const values = Object.values(specifications);
    const itemName = normalizeOptional(item?.name) || (isNc ? 'NC Roll' : 'Unmapped stock');
    const productKey = itemName.replace(/\s+/g, ' ').toLowerCase();
    const grade = item?.attributes?.find(attribute => attribute.code === 'product_grade')
      || item?.attributes?.find(attribute => attribute.code === 'grade');
    const normalizedGrade = normalizeOptional(grade?.normalizedValue ?? grade?.valueString ?? grade?.valueNumber);
    const productGrade = normalizeOptional(grade?.displayValue) || normalizedGrade;
    const gradeKey = (normalizedGrade || productGrade)?.replace(/\s+/g, ' ').toLowerCase() || null;
    const id = unit === 'roll' && item?.familyId && !values.includes(null)
      ? JSON.stringify(['roll', item.familyId, categoryId, productKey, gradeKey, isNc, ...values])
      : JSON.stringify(['item', _id.itemId, unit, isNc]);
    const active = item?.status === 'active';
    const group = groups.get(id) || {
      id, name: itemName, categoryId, categoryName: item?.category?.[0]?.name || null,
      familyCode: familyCode || null, isNc, unit, productGrade, ...specifications,
      onHand: 0, available: 0, reserved: 0,
      ...(isNc && { onHandWeightKg: 0 }),
      active, skus: new Set(), packing: new Map(),
    };
    if ((active && !group.active) || (active === group.active && itemName.localeCompare(group.name) < 0)) {
      group.name = itemName;
      group.productGrade = productGrade;
      group.active = active;
    }
    if (item?.sku) group.skus.add(item.sku);
    group.onHand += onHand;
    group.available += available;
    group.reserved += reserved;
    if (isNc && group.onHandWeightKg !== null) {
      group.onHandWeightKg = missingWeight ? null : roundQuantity(group.onHandWeightKg + weightKg);
    }

    const label = stockPackingLabel(_id);
    const packingKey = label.toLowerCase();
    const packing = group.packing.get(packingKey) || { label, onHand: 0, available: 0 };
    if (label.localeCompare(packing.label) < 0) packing.label = label;
    packing.onHand += onHand;
    packing.available += available;
    group.packing.set(packingKey, packing);
    groups.set(id, group);
  }

  return {
    groups: [...groups.values()]
      .sort((a, b) => a.name.localeCompare(b.name) || Number(a.isNc) - Number(b.isNc)
        || a.temperature - b.temperature || a.density - b.density || a.length - b.length
        || a.width - b.width || a.thickness - b.thickness || a.id.localeCompare(b.id))
      .map(({ active, skus, packing, ...group }) => ({
        ...group, onHand: roundQuantity(group.onHand), available: roundQuantity(group.available),
        reserved: roundQuantity(group.reserved), skus: [...skus].sort(),
        packing: [...packing.values()]
          .map(row => ({ ...row, onHand: roundQuantity(row.onHand), available: roundQuantity(row.available) }))
          .filter(row => row.onHand > 0)
          .sort((a, b) => a.label.localeCompare(b.label)),
      })),
  };
}

export function stockItemFilters(query = {}) {
  const filter = stockItemSearchFilter(query.search);
  if (query.itemClassId) {
    objectId(query.itemClassId, 'itemClassId');
    filter.itemClassId = query.itemClassId;
  }
  if (query.temperature) {
    const raw = String(query.temperature).trim();
    if (!/^\d{1,5}$/.test(raw)) throw fail('Invalid classification temperature', 400, 'INVALID_TEMPERATURE');
    filter.attributes = { $elemMatch: { code: 'classification_temperature', normalizedValue: String(Number(raw)) } };
  }
  return filter;
}

// InventoryBalance is the same source used by the by-lot inventory view.
// Group before joining lot metadata, and don't page-limit individual lots.
export async function groupStockPacking(company, itemIds, { byWarehouse = false, qualityStatus, limit } = {}) {
  if (!itemIds.length) return [];
  objectId(company, 'company');
  const companyId = new mongoose.Types.ObjectId(String(company));
  const group = { itemId: '$_id.itemId', packingKey: { $ifNull: ['$lot.packingKey', { $toUpper: { $ifNull: ['$lot.packingLabel', 'UNPACKED'] } }] } };
  if (byWarehouse) group.warehouseId = '$_id.warehouseId';

  return InventoryBalance.aggregate([
    { $match: { companyId, itemId: { $in: itemIds }, onHand: { $gt: 0 },
      ...(qualityStatus ? { qualityStatus: normalizeCode(qualityStatus) } : {}) } },
    { $group: { _id: { lotId: '$lotId', itemId: '$itemId', warehouseId: '$warehouseId' },
      onHand: { $sum: '$onHand' }, available: { $sum: '$available' }, uom: { $first: '$baseUom' } } },
    { $lookup: { from: InventoryLot.collection.name,
      localField: '_id.lotId', foreignField: '_id', as: 'lot',
      pipeline: [{ $match: { companyId } }, { $project: { packingKey: 1, packingLabel: 1 } }] } },
    { $set: { lot: { $first: '$lot' } } },
    { $group: { _id: group, onHand: { $sum: '$onHand' }, available: { $sum: '$available' },
      packing: { $first: { $ifNull: ['$lot.packingLabel', 'Unpacked'] } }, uom: { $first: '$uom' } } },
    { $set: { onHand: { $round: ['$onHand', 6] }, available: { $round: ['$available', 6] } } },
    { $match: { $or: [{ available: { $gt: 0 } }, { $and: [
      { '_id.packingKey': { $not: /^unpacked$/i } }, { packing: { $not: /^\s*unpacked\s*$/i } },
    ] }] } },
    ...(byWarehouse ? [] : [
      { $sort: { '_id.packingKey': 1 } },
      { $group: { _id: '$_id.itemId', available: { $sum: '$available' }, packingStock: { $push: {
        key: '$_id.packingKey', packing: '$packing', onHand: '$onHand', available: '$available',
      } } } },
      { $set: { available: { $round: ['$available', 6] } } },
      { $sort: { available: -1, _id: 1 } },
      ...(limit ? [{ $limit: limit }] : []),
    ]),
  ]);
}

export async function listBlanketStockByPacking(companyId, query = {}) {
  const family = await ItemFamily.exists({ companyId, code: 'BLANKET' });
  if (!family) return [];
  const items = await ItemMaster.find({ companyId, familyId: family._id, ...stockItemFilters(query) })
    .select('name sku attributes baseUom').lean();
  const groups = await groupStockPacking(companyId, items.map(item => item._id), { byWarehouse: true, qualityStatus: query.qualityStatus });
  if (!groups.length) return [];
  const warehouses = await Warehouse.find({ companyId, _id: { $in: groups.map(row => row._id.warehouseId) } }).select('name code').lean();
  const itemById = new Map(items.map(item => [String(item._id), item]));
  const warehouseById = new Map(warehouses.map(warehouse => [String(warehouse._id), warehouse]));
  return groups.map(({ _id, packing, onHand, available, uom }) => ({
    _id: `${_id.itemId}:${_id.warehouseId}:${_id.packingKey}`, item: itemById.get(String(_id.itemId)),
    warehouse: warehouseById.get(String(_id.warehouseId)), packing, onHand: roundQuantity(onHand),
    available: roundQuantity(available), uom,
  })).sort((a, b) => a.item.sku.localeCompare(b.item.sku) || a.packing.localeCompare(b.packing) || a._id.localeCompare(b._id));
}

export async function stockFilterOptions(companyId) {
  const [{ classes, attributes }, warehouseCount] = await Promise.all([
    listItemSetup(companyId), Warehouse.countDocuments({ companyId, status: 'active' }),
  ]);
  return {
    categories: classes.filter(row => row.capabilities?.inventory).map(({ _id, code, name }) => ({ _id, code, name })),
    temperatures: (attributes.find(row => row.code === 'classification_temperature')?.allowedValues || [])
      .filter(row => row.active !== false).map(({ value, label }) => ({ value: String(value), label })),
    warehouseCount,
  };
}

export async function listTransactions(companyId, query = {}) {
  const limit = listLimit(query.limit);
  const filter = { companyId };
  if (query.type) filter.type = normalizeCode(query.type);
  if (query.itemId) filter['entries.itemId'] = query.itemId;
  if (query.referenceType) filter.referenceType = normalizeCode(query.referenceType);
  if (query.transactionId != null) {
    if (!mongoose.isObjectIdOrHexString(query.transactionId)) {
      throw fail('Select a valid stock movement', 400, 'INVALID_INVENTORY_MOVEMENT');
    }
    filter._id = query.transactionId;
  }
  if (query.before != null || query.beforeId != null) {
    const before = typeof query.before === 'string' ? new Date(query.before) : null;
    if (!before || !Number.isFinite(before.getTime()) || !mongoose.isObjectIdOrHexString(query.beforeId)) {
      throw fail('Select a valid stock movement page', 400, 'INVALID_INVENTORY_MOVEMENT_CURSOR');
    }
    filter.$or = [{ effectiveAt: { $lt: before } }, { effectiveAt: before, _id: { $lt: query.beforeId } }];
  }
  return InventoryTransaction.find(filter)
    .populate('entries.itemId', 'sku name')
    .populate('entries.warehouseId', 'code name')
    .sort({ effectiveAt: -1, _id: -1 })
    .limit(limit)
    .lean();
}

async function serialItemFilter(companyId, query) {
  // Existing precedence is family, then SKU, then ID.
  if (query.familyCode) {
    const family = await ItemFamily.findOne({
      companyId,
      code: normalizeCode(query.familyCode),
      status: 'active',
    }).select('_id').lean();
    return family
      ? { $in: await ItemMaster.distinct('_id', { companyId, familyId: family._id }) }
      : { $in: [] };
  }
  if (query.sku) {
    const item = await ItemMaster.exists({ companyId, sku: normalizeCode(query.sku) });
    return item?._id ?? null;
  }
  return query.itemId || undefined;
}

async function serialLotFilter(companyId, packingKey) {
  if (!packingKey) return undefined;
  const key = normalizeCode(packingKey);
  return { $in: await InventoryLot.distinct('_id', {
    companyId, packingKey: key === 'UNPACKED' ? null : key,
  }) };
}

export async function listSerials(companyId, query = {}) {
  const limit = listLimit(query.limit, 500, 1000);
  const filter = { companyId };
  if (query.state) filter.state = normalizeCode(query.state);
  if (query.qualityStatus) filter.qualityStatus = normalizeCode(query.qualityStatus);
  if (query.warehouseId) filter.warehouseId = query.warehouseId;
  if (query.serialNo) filter.serialNo = String(query.serialNo).trim();
  if (query.date) {
    const startOfDay = new Date(query.date);
    startOfDay.setUTCHours(0, 0, 0, 0);

    const endOfDay = new Date(query.date);
    endOfDay.setUTCHours(23, 59, 59, 999);

    filter.manufacturedAt = { $gte: startOfDay, $lte: endOfDay };
  }
  const [itemId, lotId] = await Promise.all([
    serialItemFilter(companyId, query), serialLotFilter(companyId, query.packingKey),
  ]);
  if (itemId !== undefined) filter.itemId = itemId;
  if (lotId !== undefined) filter.lotId = lotId;
  const request = InventorySerial.find(filter)
    .sort({ createdAt: 1, _id: 1 })
    .limit(limit)
    .lean();
  if (query.view === 'registry') {
    // Keep everything the registry uses to filter, display, or reprint a
    // label. The existing full list and serial detail remain unchanged.
    return request.select('serialNo itemId lotId campaignId qualityStatus catchQuantity catchUom manufacturedAt createdAt traceSnapshot')
      .populate('itemId', 'sku name')
      .populate('campaignId', 'name')
      .populate('lotId', 'lotNo qualityStatus');
  }
  return request
    .populate('itemId', 'sku name attributes baseUom catchUom')
    .populate('warehouseId', 'code name')
    .populate('campaignId', 'name startDate endDate status')
    .populate({
      path: 'lotId',
      select: 'lotNo processStatus qualityStatus packingLabel packingKey packagingComponents manufacturedAt campaignId',
      populate: { path: 'packagingComponents.itemId', select: 'sku name baseUom' },
    });
}

export async function inventorySerialDetails(companyId, serialNo) {
  const normalized = String(serialNo || '').trim();
  if (!isValidInventorySerial(normalized)) {
    throw fail('Serial number is invalid', 404, 'SERIAL_NOT_FOUND');
  }
  const serial = await InventorySerial.findOne({ companyId, serialNo: normalized })
    .select(
      'serialNo state qualityStatus catchQuantity catchUom catchSource manufacturedAt '
      + 'traceSnapshot campaignId lotId itemId companyId parentSerialId'
    )
    .lean();
  if (!serial) throw fail('Serial number was not found', 404, 'SERIAL_NOT_FOUND');
  const snapshot = serial.traceSnapshot || {};
  // Current labels use the immutable snapshot. Only older/incomplete records
  // need live catalog relations for their original fallback fields.
  const fallbacks = [];
  if (!snapshot.productName || !snapshot.sku || !snapshot.specifications) {
    fallbacks.push({ path: 'itemId', select: 'sku name attributes' });
  }
  if (!snapshot.campaignName && serial.campaignId) fallbacks.push({ path: 'campaignId', select: 'name' });
  if (!snapshot.lotNo) fallbacks.push({ path: 'lotId', select: 'lotNo' });
  if (!snapshot.manufacturerName) fallbacks.push({ path: 'companyId', select: 'companyName' });
  if (fallbacks.length) await InventorySerial.populate(serial, fallbacks.map(
    path => ({ ...path, options: { lean: true } }),
  ));
  return serialTrace(serial, {
    item: serial.itemId, campaign: serial.campaignId, lot: serial.lotId, company: serial.companyId,
  });
}

export function serialTrace(serial, { item, campaign, lot, company }) {
  const snapshot = serial.traceSnapshot || {};
  return {
    valid: true,
    serialNo: serial.serialNo,
    product: {
      name: snapshot.productName || item?.name,
      sku: snapshot.sku || item?.sku,
      specifications: snapshot.specifications || traceSpecifications(item?.attributes),
    },
    manufacturerName: snapshot.manufacturerName || company?.companyName,
    campaignName: snapshot.campaignName || campaign?.name || null,
    lotNo: snapshot.lotNo || lot?.lotNo,
    manufacturedAt: serial.manufacturedAt,
    weight: serial.catchQuantity,
    weightUom: serial.catchUom,
    weightSource: serial.catchSource,
    qualityStatus: serial.qualityStatus,
    lifecycleStatus: serial.state,
    derivedFromAnotherSerial: Boolean(serial.parentSerialId),
  };
}

export async function scannedRollDetails(companyId, serialNo, { canAdjust = false } = {}) {
  const normalized = String(serialNo || '').trim();
  if (!isValidInventorySerial(normalized)) throw fail('Serial number is invalid', 404, 'SERIAL_NOT_FOUND');
  const serial = await InventorySerial.findOne({ companyId, serialNo: normalized }).lean();
  if (!serial) throw fail('Serial number was not found', 404, 'SERIAL_NOT_FOUND');
  const [item, warehouse, lot, campaign, production, company] = await Promise.all([
    ItemMaster.findOne({ _id: serial.itemId, companyId })
      .select('sku name description attributes baseUom catchUom catchMode nominalFactor status')
      .lean(),
    Warehouse.findOne({ _id: serial.warehouseId, companyId }).select('code name').lean(),
    InventoryLot.findOne({ _id: serial.lotId, companyId, itemId: serial.itemId })
      .select('lotNo warehouseId bin packingLabel processStatus qualityStatus status receivedAt manufacturedAt expiresAt supplierLotNo originalQuantity onHandQuantity reservedQuantity originalCatchQuantity onHandCatchQuantity baseUom catchUom packagingComponents')
      .populate({ path: 'packagingComponents.itemId', match: { companyId }, select: 'sku name baseUom' })
      .lean(),
    serial.campaignId ? Campaign.findOne({ _id: serial.campaignId, companyId }).select('name startDate endDate status').lean() : null,
    ProductionBlanketRoll.findOne({ companyId, inventorySerialNo: normalized })
      .select('recordId batchNo scaleNo at productCode temperatureValue densityValue sizeCode dimensions weightKg statusOk inventoryStatus -_id')
      .lean(),
    serial.traceSnapshot?.manufacturerName ? null : Company.findById(companyId).select('companyName').lean(),
  ]);
  let rejectionUnavailableReason = canAdjust ? rollRejectionReason(serial, lot) : 'You do not have permission to reject stock.';
  if (!rejectionUnavailableReason) {
    const [otherSerial, dispatch] = await Promise.all([
      InventorySerial.exists({ companyId, lotId: serial.lotId, _id: { $ne: serial._id } }),
      activeRollDispatch(companyId, serial._id),
    ]);
    if (otherSerial) rejectionUnavailableReason = 'This stock lot contains other serials.';
    else if (dispatch) rejectionUnavailableReason = 'Remove this roll from dispatch before rejecting it.';
  }
  return {
    ...serialTrace(serial, { item, lot, campaign, company }),
    item, warehouse, lot, campaign, production,
    inventory: {
      state: serial.state, qualityStatus: serial.qualityStatus,
      bin: serial.bin || null, baseQuantity: serial.baseQuantity,
      baseUom: item?.baseUom || lot?.baseUom || null,
      measuredAt: serial.measuredAt || null, sourceType: serial.sourceType || null,
      manualReason: serial.manualReason || null, createdAt: serial.createdAt,
    },
    actions: { canReject: !rejectionUnavailableReason, rejectionUnavailableReason, choppingSerialSupported: true },
  };
}

export async function inventorySummary(companyId) {
  objectId(companyId, 'companyId');
  // Mongoose does not cast aggregation filters the way it casts find().
  const company = new mongoose.Types.ObjectId(String(companyId));
  const [stock, costs] = await Promise.all([
    InventoryBalance.aggregate([
      { $match: { companyId: company } },
      {
        $group: {
          _id: {
            qualityStatus: '$qualityStatus',
            baseUom: '$baseUom',
          },
          quantity: { $sum: '$onHand' },
          available: { $sum: '$available' },
          buckets: { $sum: 1 },
        },
      },
    ]),
    InventoryCostBalance.aggregate([
      { $match: { companyId: company } },
      {
        $group: {
          _id: null,
          inventoryValue: { $sum: '$inventoryValue' },
          stockedItems: { $sum: { $cond: [{ $gt: ['$quantity', 0] }, 1, 0] } },
        },
      },
    ]),
  ]);
  return {
    stock,
    inventoryValue: costs[0]?.inventoryValue || 0,
    stockedItems: costs[0]?.stockedItems || 0,
  };
}

export async function inventoryReceiptContext(companyId) {
  return {
    campaigns: await Campaign.find({ companyId, status: 'RUNNING' })
      .select('_id name startDate endDate status')
      .sort({ startDate: -1, _id: -1 })
      .lean(),
    serialPolicy: {
      digits: 16,
      generatedBy: 'BACKEND',
      maxUnitsPerReceipt: 1000,
    },
  };
}
