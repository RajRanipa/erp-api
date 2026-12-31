import mongoose from 'mongoose';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import ManufacturingRecipe, { activeRecipeAt } from '../models/ManufacturingRecipe.js';
import { ITEM_FAMILY_CATALOG } from '../config/itemMasterCatalog.js';
import InventorySerial from '../models/InventorySerial.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import Warehouse from '../models/Warehouse.js';
import {
  postGatewayPackedBlanketReceipt,
  postReceipt,
} from './inventoryService.js';
import { AppError } from '../utils/errorHandler.js';
import { resolveGatewayDimensions } from '../utils/gatewayDimensions.js';
import { isValidInventorySerial } from '../utils/serialNumber.js';
import { gatewayFailureResult, gatewayRecoveryFields } from './gatewayRecoveryPolicy.js';
import { gatewayHmiPackingSelection, gatewayPackingSelection } from './itemPackingOptionService.js';

export { GATEWAY_SIZE_CODE_MAP } from '../utils/gatewayDimensions.js';

export const GATEWAY_PRODUCT_FAMILY = Object.freeze({
  1: 'BLANKET',
  2: 'BULK',
  3: 'BOARD',
  4: 'MODULE',
  5: 'ET',
});

export const shouldAutoPackGatewayReceipt = (familyCode, receiptInput = {}) =>
  normalizeCode(familyCode) === 'BLANKET'
  && normalizeCode(receiptInput.qualityStatus) === 'AVAILABLE';

// A Siemens REAL for 0.05 kg can arrive as 0.05000000074505806.
const blanketEmptyLimitKg = Math.fround(0.05);
export function gatewayBlanketWeightError({ productCode, weightKg }) {
  if (Number(productCode) !== 1 || !Number.isFinite(weightKg) || weightKg > blanketEmptyLimitKg) return null;
  return new AppError('Blanket weight must exceed the empty-scale limit of 0.05 kg.', {
    statusCode: 400, code: 'GATEWAY_EMPTY_BLANKET_WEIGHT',
  });
}

const labelWeight = value => Number(Number(value || 0).toFixed(3));
const isPrintableGatewayBlanket = document => Number(document?.productCode) === 1
  && document.statusOk === true && !gatewayBlanketWeightError(document);

export function buildGatewayPrintJob({
  document,
  serial,
}) {
  if (!isPrintableGatewayBlanket(document) || !isValidInventorySerial(serial?.serialNo)) {
    return null;
  }
  const serialNo = String(serial.serialNo);
  const manufacturedAt = serial.manufacturedAt || document.at;
  const snapshot = serial.traceSnapshot || {};
  return {
    schemaVersion: '1.0',
    jobId: `SERIAL_LABEL:${serialNo}`,
    kind: 'SERIAL_LABEL',
    template: 'BLANKET_ROLL_BARCODE_V1',
    copies: 1,
    data: {
      manufacturerName: snapshot.manufacturerName || null,
      productName: snapshot.productName || null,
      serialNo,
      sku: snapshot.sku || null,
      lotNo: snapshot.lotNo || null,
      weight: {
        value: labelWeight(serial.catchQuantity ?? document.weightKg),
        uom: serial.catchUom || 'kg',
      },
      manufacturedAt: manufacturedAt ? new Date(manufacturedAt).toISOString() : null,
      qualityStatus: serial.qualityStatus || 'ACCEPTED',
      specifications: snapshot.specifications || [],
      productionRecordId: String(document._id || ''),
      gatewayRecordId: String(document.recordId || ''),
    },
    barcode: {
      format: 'CODE_128',
      value: serialNo,
    },
  };
}

async function attachGatewayPrintJob(document, { serial: committedSerial, ...result }) {
  if (!isPrintableGatewayBlanket(document)) {
    return { ...result, printStatus: 'NOT_APPLICABLE', printJob: null };
  }
  if (!result.posted) {
    return { ...result, printStatus: 'PENDING', printJob: null };
  }
  const serialFilter = result.serialId
    ? { _id: result.serialId }
    : { serialNo: result.serialNo };
  // A new receipt already carries the committed serial. Replay of a linked
  // record still loads the same serial from storage.
  const serial = committedSerial ?? await InventorySerial.findOne({
    ...serialFilter,
    companyId: document.companyId,
  })
    .select('serialNo catchQuantity catchUom manufacturedAt qualityStatus traceSnapshot')
    .lean();
  const printJob = buildGatewayPrintJob({ document, serial });
  return {
    ...result,
    printStatus: printJob ? 'READY' : 'UNAVAILABLE',
    printJob,
  };
}

const normalizeCode = value => String(value ?? '')
  .trim()
  .toUpperCase()
  .replace(/[^A-Z0-9_-]+/g, '-')
  .replace(/^-+|-+$/g, '');

const escapeRegex = value =>
  String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const finiteNumber = (value, field) => {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new AppError(`${field} must be a finite number`, {
      statusCode: 400,
      code: 'INVALID_GATEWAY_RECORD',
      details: { field, value },
    });
  }
  return number;
};

const normalizedNumber = (value, field) => String(finiteNumber(value, field));

export function gatewayIdentityForRecord({
  productCode,
  moduleStripCount,
  temperatureValue,
  densityValue,
  sizeCode,
  dimensions,
}) {
  const numericProductCode = Number(productCode);
  const familyCode = numericProductCode === 4 && moduleStripCount != null
    ? 'MODULE_STRIP' : GATEWAY_PRODUCT_FAMILY[numericProductCode];
  if (!familyCode) {
    throw new AppError(`Unsupported gateway productCode: ${productCode}`, {
      statusCode: 400,
      code: 'INVALID_PRODUCT_CODE',
    });
  }

  const attributes = [{
    code: 'classification_temperature',
    normalizedValue: normalizedNumber(temperatureValue, 'temperature'),
  }];
  if (['BLANKET', 'MODULE', 'MODULE_STRIP'].includes(familyCode)) {
    attributes.push({
      code: 'density',
      normalizedValue: normalizedNumber(densityValue, 'density'),
    });
    const size = resolveGatewayDimensions({ dimensions, sizeCode });
    if (!size) {
      if (dimensions != null) {
        throw new AppError('Gateway dimensions must be positive whole millimetres', {
          statusCode: 400,
          code: 'INVALID_GATEWAY_DIMENSIONS',
        });
      }
      throw new AppError(`Unsupported gateway sizeCode: ${sizeCode}`, {
        statusCode: 400,
        code: 'INVALID_SIZE_CODE',
      });
    }
    attributes.push(
      { code: 'length', normalizedValue: String(size.length) },
      { code: 'width', normalizedValue: String(size.width) },
      { code: 'thickness', normalizedValue: String(size.thickness) },
    );
  }
  return { familyCode, attributes };
}

export function gatewayQuantityForItem(weightKg, item, moduleStripCount) {
  const weight = finiteNumber(weightKg, 'weight');
  if (weight <= 0) {
    throw new AppError('weight must be greater than zero', {
      statusCode: 400,
      code: 'INVALID_WEIGHT',
    });
  }
  const baseUom = String(item?.baseUom || '').trim().toLowerCase();
  if (moduleStripCount != null) {
    if (baseUom !== 'nos') {
      throw new AppError('Gateway Module Strip items must be counted in nos', {
        statusCode: 409,
        code: 'GATEWAY_UOM_MISMATCH',
      });
    }
    return moduleStripCount;
  }
  if (baseUom === 'kg') return weight;
  if (['g', 'gram', 'grams'].includes(baseUom)) return weight * 1000;
  if (['ton', 'tonne', 't'].includes(baseUom)) return weight / 1000;
  if (['roll', 'rolls', 'nos', 'pc', 'pcs', 'piece', 'pieces', 'unit', 'units', 'bag', 'bags']
    .includes(baseUom)) return 1;
  throw new AppError(`Gateway weight cannot be posted to Item Master UOM "${item?.baseUom}"`, {
    statusCode: 409,
    code: 'GATEWAY_UOM_MISMATCH',
  });
}

export function buildGatewayInventoryReceiptInput({
  companyId,
  warehouseId,
  gatewayId,
  recordId,
  scaleNo,
  weightKg,
  statusOk,
  productCode,
  moduleStripCount,
  batchNo,
  productionId,
  campaignId,
  at,
  item,
}) {
  const manufacturedAt = new Date(at);
  if (Number.isNaN(manufacturedAt.getTime())) {
    throw new AppError('Gateway manufacture date/time is invalid', {
      statusCode: 400,
      code: 'INVALID_GATEWAY_DATE',
    });
  }
  const weight = finiteNumber(weightKg, 'weight');
  const weightError = gatewayBlanketWeightError({ productCode, weightKg: weight });
  if (weightError) throw weightError;
  const quantity = gatewayQuantityForItem(weight, item, moduleStripCount);
  const accepted = Boolean(statusOk) || Number(productCode) === 5;
  const qualitySuffix = accepted ? 'OK' : 'REJ';
  const productionDate = manufacturedAt.toISOString().slice(0, 10).replaceAll('-', '');
  const cleanBatchNo = normalizeCode(batchNo) || `GW-${productionDate}`;
  const hasKgCatch = String(item.catchUom || '').toLowerCase() === 'kg'
    && String(item.baseUom || '').toLowerCase() !== 'kg';
  const createsUnitTrace = Boolean(item.trackingPolicy?.serialTracked) && (accepted || Number(productCode) !== 1);
  if (moduleStripCount != null && (!hasKgCatch || item.catchMode !== 'MEASURED'
    || !item.trackingPolicy?.lotTracked || createsUnitTrace)) {
    throw new AppError('Gateway Module Strip items require measured kg and lot tracking without serials', {
      statusCode: 409,
      code: 'GATEWAY_UOM_MISMATCH',
    });
  }

  return {
    idempotencyKey: `PROD_GATEWAY:${companyId}:${gatewayId}:${recordId}:${scaleNo}`,
    itemId: item._id,
    warehouseId,
    quantity,
    catchQuantity: hasKgCatch ? weight : undefined,
    unitCost: Number(
      process.env.GATEWAY_DEFAULT_UNIT_COST || 0,
    ),
    lotNo: `${cleanBatchNo}-${qualitySuffix}`.slice(0, 120),
    qualityStatus: accepted ? 'AVAILABLE' : 'REJECTED',
    processStatus: accepted ? 'AVAILABLE' : 'REJECTED',
    manufacturedAt,
    campaignId,
    sourceType: 'PROD_GATEWAY',
    sourceId: String(productionId),
    referenceType: 'PROD_GATEWAY',
    referenceId: String(productionId),
    receiptMode: 'PRODUCTION',
    units: createsUnitTrace
      ? [{
        catchQuantity: hasKgCatch ? weight : undefined,
        catchSource: 'PLC_PI',
        manufacturedAt,
        measuredAt: manufacturedAt,
      }]
      : undefined,
  };
}

export async function resolveGatewayWarehouseId(companyId) {
  const fixedId = process.env.GATEWAY_WAREHOUSE_ID;
  if (fixedId) {
    const warehouse = await Warehouse.findOne({
      _id: fixedId,
      companyId,
      status: 'active',
    }).select('_id').lean();
    return warehouse?._id || null;
  }
  const fixedCode = process.env.GATEWAY_WAREHOUSE_CODE;
  if (fixedCode) {
    const warehouse = await Warehouse.findOne({
      companyId,
      status: 'active',
      code: { $regex: new RegExp(`^${escapeRegex(fixedCode)}$`, 'i') },
    }).select('_id').lean();
    return warehouse?._id || null;
  }
  const fixedName = process.env.GATEWAY_WAREHOUSE_NAME;
  if (fixedName) {
    const warehouse = await Warehouse.findOne({
      companyId,
      status: 'active',
      name: { $regex: new RegExp(`^${escapeRegex(fixedName)}$`, 'i') },
    }).select('_id').lean();
    return warehouse?._id || null;
  }
  const warehouse = await Warehouse.findOne({ companyId, status: 'active' })
    .sort({ createdAt: 1, _id: 1 })
    .select('_id')
    .lean();
  return warehouse?._id || null;
}

export async function resolveGatewayItem({
  companyId,
  productCode,
  moduleStripCount,
  temperatureValue,
  densityValue,
  sizeCode,
  dimensions,
  statusOk,
  at,
}) {
  const { familyCode, attributes } = gatewayIdentityForRecord({
    productCode,
    moduleStripCount,
    temperatureValue,
    densityValue,
    sizeCode,
    dimensions,
  });
  if (familyCode === 'BOARD') {
    return {
      item: null,
      familyCode,
      status: 'NOT_APPLICABLE',
      message: 'Board inventory must be posted through the Board Production Order workflow',
    };
  }
  // Aggregation does not cast string IDs. Scope both collections to the
  // company and retain the family row even when no item matches.
  const company = new mongoose.Types.ObjectId(String(companyId));
  // The Blanket receipt checks its recipe inside the inventory transaction.
  const checkBom = statusOk === true && familyCode !== 'BLANKET' && ITEM_FAMILY_CATALOG.some(family =>
    family.code === familyCode && family.classCode === 'FINISHED_GOOD');
  const [family] = await ItemFamily.aggregate([
    { $match: { companyId: company, code: familyCode, status: 'active' } },
    { $lookup: {
      from: ItemMaster.collection.name,
      localField: '_id',
      foreignField: 'familyId',
      pipeline: [
        { $match: {
          companyId: company,
          status: 'active',
          'capabilities.inventory': true,
          attributes: { $all: attributes.map(attribute => ({ $elemMatch: attribute })) },
        } },
        // Two matches are ambiguous. No ordering can choose a valid winner.
        { $limit: 2 },
        { $project: { sku: 1, baseUom: 1, catchUom: 1, catchMode: 1, trackingPolicy: 1 } },
        ...(checkBom ? [{ $lookup: {
          from: ManufacturingRecipe.collection.name, localField: '_id', foreignField: 'outputItemId',
          pipeline: [{ $match: { companyId: company, ...activeRecipeAt(at ? new Date(at) : undefined) } },
            { $limit: 1 }, { $project: { _id: 1 } }],
          as: 'effectiveBoms',
        } }] : []),
      ],
      as: 'items',
    } },
    { $project: { items: 1 } },
  ]);
  if (!family) {
    return {
      item: null,
      familyCode,
      status: 'PENDING_MAPPING',
      message: `Active Item Master family ${familyCode} was not found`,
    };
  }
  if (family.items.length > 1) {
    return {
      item: null,
      familyCode,
      status: 'PENDING_MAPPING',
      message:
        `Multiple active ${familyCode} Item Master records match the PLC attributes; `
        + 'add a gateway discriminator or keep only one matching active Item',
    };
  }
  const [item] = family.items;
  if (!item) {
    return {
      item: null,
      familyCode,
      status: 'PENDING_MAPPING',
      message: `No active ${familyCode} Item Master record matches the PLC attributes`,
    };
  }
  return { item, familyCode, status: 'RESOLVED', message: null, missingBom: checkBom && !item.effectiveBoms.length };
}

export async function postGatewayInventory(input, resolution) {
  const resolved = resolution ?? await resolveGatewayItem(input);
  if (!resolved.item) {
    return {
      posted: false,
      status: resolved.status,
      familyCode: resolved.familyCode,
      message: resolved.message,
    };
  }
  const receiptInput = buildGatewayInventoryReceiptInput({
    ...input,
    item: resolved.item,
  });
  const shouldAutoPack = shouldAutoPackGatewayReceipt(resolved.familyCode, receiptInput);
  const timings = {};
  let result;
  if (shouldAutoPack) {
    const startedAt = performance.now();
    try {
      result = await postGatewayPackedBlanketReceipt(input.companyId, null, receiptInput, timings);
    } catch (error) {
      if (error.code !== 'FINISHED_GOOD_BOM_REQUIRED') throw error;
      return {
        posted: false, status: 'PENDING_MAPPING', itemId: resolved.item._id, familyCode: resolved.familyCode,
        missingBom: true, failureCode: error.code, message: error.message,
      };
    } finally {
      console.info('[gateway:packed-receipt-timing]', JSON.stringify({
        recordId: input.recordId,
        ms: Math.round(performance.now() - startedAt),
        ...timings,
      }));
    }
  } else {
    result = await postReceipt(input.companyId, null, receiptInput);
  }
  const serial = result.serials?.[0] || null;
  // A held weighing keeps its raw HMI choice. Resolve it once the roll is received,
  // so a packing option configured alongside the missing BOM can be used.
  const receiptItemId = result.transaction.entries.find(entry => entry.direction === 'IN')?.itemId;
  let selection = input.packingSelection;
  if (selection?.status === 'PENDING') {
    selection = input.packingTypeCode != null
      ? await gatewayHmiPackingSelection(input.companyId, receiptItemId, input.packingTypeCode, input.unitsPerPack,
        result.transaction.entries.filter(entry => entry.direction === 'OUT').map(entry => entry.itemId))
      : await gatewayPackingSelection(input.companyId, receiptItemId, input.packingChoiceCode, input.unitsPerPack);
    const saved = await ProductionBlanketRoll.updateOne({
      companyId: input.companyId, _id: input.productionId, 'packingSelection.status': 'PENDING',
    }, { $set: { packingSelection: selection } });
    if (!saved.matchedCount) {
      const original = await ProductionBlanketRoll.findOne({ companyId: input.companyId, _id: input.productionId })
        .select('packingSelection').lean();
      selection = original?.packingSelection;
    }
  }
  const unmatchedChoice = selection && (selection.status !== 'MATCHED' || String(selection.itemId) !== String(receiptItemId));
  let packingGroupStatus = input.packingGroupStatus;
  let packingGroupError = input.packingGroupError;
  if (input.packingGroupId && input.packingMemberNo && !packingGroupStatus) {
    if (!selection || unmatchedChoice) {
      packingGroupStatus = 'REVIEW_REQUIRED';
      packingGroupError = 'No matching packing option for this finished item and pack size.';
    } else if (selection.baseOnly === false && selection.packingItemId && serial?.serialNo) {
      packingGroupStatus = 'READY';
    } else if (selection.baseOnly !== true) {
      packingGroupStatus = 'REVIEW_REQUIRED';
      packingGroupError = 'The outer packing group requires a mapped material and a posted roll serial.';
    }
  }
  return {
    posted: true,
    status: 'POSTED',
    itemId: receiptItemId,
    familyCode: resolved.familyCode,
    transactionId: result.transaction._id,
    serialId: serial?._id || null,
    serialNo: serial?.serialNo || null,
    serial,
    duplicate: result.duplicate,
    packingGroupStatus,
    packingGroupError,
    unmatchedPackingChoice: Boolean(shouldAutoPack && result.transaction.recipeId
      && (unmatchedChoice || packingGroupStatus === 'REVIEW_REQUIRED')),
    basePackingNeedsReview: result.transaction.basePackingNeedsReview,
    message: null,
  };
}

function inventoryLinkFields(document, result) {
  const sameBomHold = result.failureCode === 'FINISHED_GOOD_BOM_REQUIRED'
    && document.inventoryRecovery?.failureCode === result.failureCode && String(document.itemId) === String(result.itemId);
  return {
    inventoryPosted: Boolean(result.posted),
    inventoryStatus: result.status,
    inventoryLastError: result.message || null,
    inventoryLastAttemptAt: new Date(),
    ...(result.itemId && { itemId: result.itemId }),
    ...(result.missingBom && !sameBomHold && { bomAlertPending: true }),
    ...(result.unmatchedPackingChoice && { packingChoiceAlertPending: true }),
    ...(result.basePackingNeedsReview && { basePackingNeedsReview: true, bomAlertPending: true }),
    inventoryTransactionId: result.transactionId || null,
    inventorySerialId: result.serialId || null,
    inventorySerialNo: result.serialNo || null,
  };
}

export async function recordGatewayInventoryResult(document, result, leaseToken) {
  const fields = gatewayRecoveryFields(document, result);
  if (result.packingGroupStatus) fields.packingGroupStatus = result.packingGroupStatus;
  if (result.packingGroupError) fields.packingGroupError = result.packingGroupError;
  if (result.packingGroupStatus === 'READY' || (result.packingGroupStatus === 'REVIEW_REQUIRED' && document.packingGroupId)) {
    fields.packingGroupNextAttemptAt = new Date();
  }
  await ProductionBlanketRoll.updateOne(
    { _id: document._id, inventoryPosted: false,
      ...(leaseToken ? { 'inventoryRecovery.leaseToken': leaseToken } : {}) },
    { $set: { ...inventoryLinkFields(document, result), ...fields } },
  );
  return attachGatewayPrintJob(document, {
    ...result, retryScheduled: fields['inventoryRecovery.nextAttemptAt'] instanceof Date,
  });
}

export async function postAndLinkGatewayInventory({ document, warehouseId, leaseToken }) {
  if (document.inventoryPosted) {
    return attachGatewayPrintJob(document, {
      posted: true,
      status: 'POSTED',
      itemId: document.itemId || null,
      transactionId: document.inventoryTransactionId || null,
      serialId: document.inventorySerialId || null,
      serialNo: document.inventorySerialNo || null,
      packingGroupStatus: document.packingGroupStatus,
      packingGroupError: document.packingGroupError,
      packingGroupTransactionId: document.packingGroupTransactionId,
      duplicate: true,
      message: null,
    });
  }
  // A weighing saved by an older gateway can still be pending manual or scheduled replay.
  const weightError = gatewayBlanketWeightError(document);
  if (weightError) return recordGatewayInventoryResult(document, gatewayFailureResult(weightError), leaseToken);
  let result;
  if (!warehouseId) {
    result = {
      posted: false,
      status: 'PENDING_MAPPING',
      message: 'Active gateway warehouse was not found',
    };
  } else {
    let resolved;
    try {
      resolved = await resolveGatewayItem(document);
      result = await postGatewayInventory({
        companyId: document.companyId,
        warehouseId,
        gatewayId: document.gatewayId,
        recordId: document.recordId,
        scaleNo: document.scaleNo,
        productCode: document.productCode,
        moduleStripCount: document.moduleStripCount,
        weightKg: document.weightKg,
        statusOk: document.statusOk,
        batchNo: document.batchNo,
        productionId: document._id,
        campaignId: document.campaign,
        at: document.at,
        temperatureValue: document.temperatureValue,
        densityValue: document.densityValue,
        sizeCode: document.sizeCode,
        dimensions: document.dimensions,
        packingChoiceCode: document.packingChoiceCode,
        packingTypeCode: document.packingTypeCode,
        unitsPerPack: document.unitsPerPack,
        packingSelection: document.packingSelection,
        packingGroupId: document.packingGroupId,
        packingMemberNo: document.packingMemberNo,
        packingGroupStatus: document.packingGroupStatus,
        packingGroupError: document.packingGroupError,
      }, resolved);
    } catch (error) {
      result = gatewayFailureResult(error);
      if (resolved?.item) result.itemId = resolved.item._id;
      if (result.retryTechnical) console.warn('[gateway:inventory-technical-failure]', {
        recordId: document.recordId,
        errorType: error?.name || 'Error',
      });
    }
    if (resolved?.missingBom) {
      result.itemId = resolved.item._id;
      result.missingBom = true;
    }
  }
  return recordGatewayInventoryResult(document, result, leaseToken);
}
