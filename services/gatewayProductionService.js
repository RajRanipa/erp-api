import Campaign from '../models/Campaign.js';
import GatewayIngestBatch from '../models/GatewayIngestBatch.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import {
  gatewayBlanketWeightError,
  postAndLinkGatewayInventory,
  recordGatewayInventoryResult,
  resolveGatewayWarehouseId,
} from './gatewayInventoryService.js';
import { GATEWAY_POST_LEASE_MS, gatewayFailureResult } from './gatewayRecoveryPolicy.js';
import { AppError } from '../utils/errorHandler.js';
import { parseGatewaySizeFields } from '../utils/gatewayDimensions.js';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';

const SUPPORTED_PRODUCT_CODES = new Set([1, 2, 3, 4, 5]);
const SUPPORTED_SCALES = new Set([1, 2, 3]);
const MODULE_STRIP_PRODUCT_CODE = 4;
const MODULE_STRIPS_PER_WEIGH = 2;

export function buildGatewayBatchResponse({
  gatewayId,
  batchId,
  status,
  summary,
  recordResults,
}) {
  return {
    gatewayId: String(gatewayId),
    batchId,
    status,
    summary,
    recordResults,
  };
}

function safeDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function normalizeStatus(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  return ['true', '1', 'ok', 'pass', 'yes'].includes(
    String(value || '').trim().toLowerCase(),
  );
}

async function runningCampaign(companyId) {
  return Campaign.findOne({ companyId, status: 'RUNNING' }).select('_id').lean();
}

function capturePackingChoice(record, scaleNo, productCode, statusOk) {
  if (scaleNo !== 1 || productCode !== 1 || !statusOk) return {};
  const { packingTypeCode, packingChoiceCode, unitsPerPack } = record;
  const fromHmi = Object.hasOwn(record, 'packingTypeCode');
  const hasGroup = record.packingGroupId != null || record.packingMemberNo != null;
  if (!fromHmi && !hasGroup && (packingChoiceCode ?? 0) === 0 && (unitsPerPack ?? 0) === 0) return {};
  const isPlcInt = value => Number.isInteger(value) && value >= -32768 && value <= 32767;
  const code = fromHmi ? packingTypeCode : packingChoiceCode;
  const capacity = isPlcInt(unitsPerPack) ? unitsPerPack : undefined;
  const validChoice = isPlcInt(code) && code > 0 && capacity > 0
    && !(fromHmi && packingChoiceCode != null);
  const fields = {
    ...(isPlcInt(packingTypeCode) && { packingTypeCode }),
    ...(isPlcInt(packingChoiceCode) && { packingChoiceCode }),
    unitsPerPack: capacity,
    packingSelection: { status: validChoice ? 'PENDING' : 'REVIEW_REQUIRED' },
  };
  if (fromHmi && code >= 2 && code <= 5 && !hasGroup) {
    fields.packingGroupStatus = 'REVIEW_REQUIRED';
    fields.packingGroupError = 'No pack group or roll position was captured for this outer packing choice.';
  }
  if (hasGroup) {
    if (typeof record.packingGroupId === 'string' && record.packingGroupId.trim() && record.packingGroupId.length <= 80) {
      fields.packingGroupId = record.packingGroupId;
    }
    if (Number.isInteger(record.packingMemberNo) && record.packingMemberNo >= 1 && record.packingMemberNo <= capacity) {
      fields.packingMemberNo = record.packingMemberNo;
    }
    if (!fields.packingGroupId || !fields.packingMemberNo || fields.packingSelection.status === 'REVIEW_REQUIRED') {
      fields.packingGroupStatus = 'REVIEW_REQUIRED';
      fields.packingGroupError = 'Check the HMI packing code, units per pack, group ID and roll position.';
      if (fields.packingGroupId) fields.packingGroupNextAttemptAt = new Date();
    }
  }
  return fields;
}

function validateRecord(record) {
  const recordId = String(record?.recordId || '').trim();
  const scaleNo = Number(record?.scaleNo);
  const productCode = Number(record?.productCode);
  const temperatureValue = Number(record?.temperature);
  const densityValue = Number(record?.density);
  const weightKg = Number(record?.weight);
  if (!recordId || recordId.length > 120) {
    throw new AppError('recordId is required and must not exceed 120 characters', {
      statusCode: 400,
      code: 'INVALID_RECORD_ID',
    });
  }
  if (!SUPPORTED_SCALES.has(scaleNo)) {
    throw new AppError(`Unsupported scaleNo: ${record?.scaleNo}`, {
      statusCode: 400,
      code: 'INVALID_SCALE',
    });
  }
  if (!SUPPORTED_PRODUCT_CODES.has(productCode)) {
    throw new AppError(`Unsupported productCode: ${record?.productCode}`, {
      statusCode: 400,
      code: 'INVALID_PRODUCT_CODE',
    });
  }
  for (const [field, value] of Object.entries({ temperatureValue, densityValue })) {
    if (!Number.isFinite(value)) {
      throw new AppError(`${field} must be a finite number`, {
        statusCode: 400,
        code: 'INVALID_GATEWAY_RECORD',
      });
    }
  }
  if (!Number.isFinite(weightKg) || weightKg <= 0) {
    const emptyWeight = gatewayBlanketWeightError({ productCode, weightKg });
    if (emptyWeight) throw emptyWeight;
    throw new AppError('weight must be greater than zero', {
      statusCode: 400,
      code: 'INVALID_WEIGHT',
    });
  }
  const statusOk = normalizeStatus(record?.status);
  return {
    recordId,
    scaleNo,
    productCode,
    ...capturePackingChoice(record, scaleNo, productCode, statusOk),
    ...(productCode === MODULE_STRIP_PRODUCT_CODE ? { moduleStripCount: MODULE_STRIPS_PER_WEIGH } : {}),
    temperatureValue,
    densityValue,
    ...parseGatewaySizeFields(record, productCode),
    weightKg,
    batchNo: String(record?.batchNo || '').trim(),
    at: safeDate(record?.at) || new Date(),
    statusOk,
  };
}

function updateCampaignSummary(summary, record) {
  switch (record.productCode) {
    case 1:
      summary.blanketRolls += 1;
      summary.fiberKg += record.weightKg;
      if (record.statusOk) summary.goodFiberKg += record.weightKg;
      else summary.rejectedFiberKg += record.weightKg;
      break;
    case 2:
      summary.fiberKg += record.weightKg;
      if (record.statusOk) {
        summary.bulkKg += record.weightKg;
        summary.goodFiberKg += record.weightKg;
      } else summary.rejectedFiberKg += record.weightKg;
      break;
    case MODULE_STRIP_PRODUCT_CODE:
      summary.fiberKg += record.weightKg;
      if (record.statusOk) summary.goodFiberKg += record.weightKg;
      else summary.rejectedFiberKg += record.weightKg;
      break;
    case 5:
      summary.fiberKg += record.weightKg;
      summary.rejectedFiberKg += record.weightKg;
      break;
    default:
      break;
  }
}

export async function ingestBlanketBatch({ companyId, payload }) {
  if (!companyId) {
    throw new AppError('companyId is required for gateway ingestion', {
      statusCode: 400,
      code: 'MISSING_COMPANY',
    });
  }
  const {
    gatewayId,
    sentAt,
    records,
    labelFormat,
    clientBatchId = null,
    contractVersion = '1.0',
  } = payload || {};
  if (!gatewayId) {
    throw new AppError('gatewayId is required', { statusCode: 400, code: 'MISSING_GATEWAY' });
  }
  if (!Array.isArray(records) || records.length < 1 || records.length > 100) {
    throw new AppError('records must contain between 1 and 100 entries', {
      statusCode: 400,
      code: 'INVALID_PAYLOAD',
    });
  }
  // An older sender would acknowledge production and silently discard a Code 128 job.
  // Reject before storing any rows so the Pi keeps the whole batch for retry.
  if (labelFormat !== 'CODE_128' && records.some(record =>
    Number(record?.productCode) === 1 && normalizeStatus(record?.status)
    && !gatewayBlanketWeightError({ productCode: record.productCode, weightKg: Number(record.weight) }))) {
    throw new AppError('Update the gateway sender and printer worker for Code 128 labels, then retry this batch.', {
      statusCode: 409,
      code: 'GATEWAY_BARCODE_UPDATE_REQUIRED',
    });
  }
  const campaign = await runningCampaign(companyId);
  if (!campaign) {
    throw new AppError('A running Campaign is required', {
      statusCode: 409,
      code: 'RUNNING_CAMPAIGN_REQUIRED',
    });
  }
  // These are independent Mongo operations, outside the inventory transaction.
  // Keep the batch audit even if the warehouse lookup fails.
  const [batchWrite, warehouseRead] = await Promise.allSettled([
    GatewayIngestBatch.create({
      campaign: campaign._id,
      companyId,
      gatewayId: String(gatewayId),
      clientBatchId,
      contractVersion,
      sentAt: safeDate(sentAt),
      recordsCount: records.length,
      rawPayload: payload,
      processingStatus: 'RECEIVED',
    }),
    resolveGatewayWarehouseId(companyId),
  ]);
  if (batchWrite.status === 'rejected') throw batchWrite.reason;
  const batch = batchWrite.value;
  console.info('[gateway:batch-saved]', JSON.stringify({
    gatewayId: String(gatewayId),
    clientBatchId,
    batchId: String(batch._id),
    records: records.length,
    campaignId: String(campaign._id),
  }));
  if (warehouseRead.status === 'rejected') throw warehouseRead.reason;
  const warehouseId = warehouseRead.value;
  const summary = {
    received: records.length,
    inserted: 0,
    duplicates: 0,
    postedToInventory: 0,
    inventorySkipped: 0,
    inventoryPending: 0,
    printJobsReady: 0,
    printJobsUnavailable: 0,
    failed: 0,
    errors: [],
    warnings: [],
  };
  const recordResults = [];
  const campaignSummary = {
    blanketRolls: 0,
    bulkKg: 0,
    fiberKg: 0,
    goodFiberKg: 0,
    rejectedFiberKg: 0,
  };

  for (const rawRecord of records) {
    const result = {
      recordId: rawRecord?.recordId ? String(rawRecord.recordId) : null,
      scaleNo: Number(rawRecord?.scaleNo) || null,
      accepted: false,
      retryable: true,
      storageStatus: 'REJECTED',
      inventoryStatus: 'NOT_ATTEMPTED',
      printStatus: 'NOT_APPLICABLE',
      printJob: null,
      code: null,
      message: null,
    };
    recordResults.push(result);
    let record;
    let document;
    let foregroundLease = null;
    try {
      record = validateRecord(rawRecord);
      const weightError = gatewayBlanketWeightError(record);
      if (weightError) {
        // Keep the raw event in the batch audit. A replay of an old committed
        // receipt only acknowledges it; it must never issue another label.
        const posted = await ProductionBlanketRoll.findOne({
          companyId, gatewayId: String(gatewayId), recordId: record.recordId, scaleNo: record.scaleNo,
          inventoryPosted: true,
        }).select('productCode weightKg').lean();
        if (!posted || !gatewayBlanketWeightError(posted)) throw weightError;
        Object.assign(result, {
          accepted: true, retryable: false, storageStatus: 'DUPLICATE', inventoryStatus: 'POSTED',
          message: 'This low-weight Blanket was already posted. Review the original inventory receipt.',
        });
        summary.duplicates += 1;
        continue;
      }
      try {
        const leaseToken = randomUUID();
        const leaseEnd = new Date(Date.now() + GATEWAY_POST_LEASE_MS);
        document = await ProductionBlanketRoll.create({
          companyId,
          campaign: campaign._id,
          gatewayId: String(gatewayId),
          ...record,
          ingestBatchId: batch._id,
          // Let the originating request finish before a worker can pick this up.
          inventoryRecovery: { nextAttemptAt: leaseEnd, leaseUntil: leaseEnd, leaseToken },
        });
        foregroundLease = leaseToken;
        summary.inserted += 1;
        result.storageStatus = 'INSERTED';
        console.info('[gateway:record-saved]', JSON.stringify({
          gatewayId: String(gatewayId),
          batchId: String(batch._id),
          recordId: record.recordId,
          scaleNo: record.scaleNo,
          productionId: String(document._id),
          weightKg: record.weightKg,
          storageStatus: result.storageStatus,
        }));
        updateCampaignSummary(campaignSummary, record);
      } catch (error) {
        if (error?.code !== 11000) throw error;
        const existing = await ProductionBlanketRoll.findOne({
          companyId,
          gatewayId: String(gatewayId),
          recordId: record.recordId,
          scaleNo: record.scaleNo,
        });
        if (!existing) throw error;
        // A retry across a gateway upgrade may carry fields its original record never had.
        const differentSelection = existing.packingSelection && (!record.packingSelection
          || existing.packingTypeCode !== record.packingTypeCode
          || existing.packingChoiceCode !== record.packingChoiceCode || existing.unitsPerPack !== record.unitsPerPack);
        const differentGroup = (existing.packingGroupId != null || existing.packingMemberNo != null)
          && (existing.packingGroupId !== record.packingGroupId || existing.packingMemberNo !== record.packingMemberNo);
        if (differentSelection || differentGroup) {
          result.retryable = false;
          throw new AppError('This record was already saved with a different HMI packing selection.', {
            statusCode: 409, code: 'GATEWAY_PACKING_SELECTION_CONFLICT',
          });
        }
        document = existing;
        summary.duplicates += 1;
        result.storageStatus = 'DUPLICATE';
        console.info('[gateway:record-duplicate]', JSON.stringify({
          gatewayId: String(gatewayId),
          batchId: String(batch._id),
          recordId: record.recordId,
          scaleNo: record.scaleNo,
          productionId: String(document._id),
        }));
      }
      result.accepted = true;
      result.retryable = false;
      const inventoryStartedAt = performance.now();
      let inventory;
      if (result.storageStatus === 'DUPLICATE' && !document.inventoryPosted) {
        const recovery = document.inventoryRecovery;
        const claim = !recovery?.reviewRequired && recovery?.nextAttemptAt
          && recovery.nextAttemptAt <= new Date()
          ? await claimInventoryRecovery(document, autoRecoveryFilter(new Date())) : null;
        inventory = claim ? await postAndLinkGatewayInventory({ ...claim, warehouseId }) : {
          status: document.inventoryStatus,
          message: document.inventoryLastError,
          retryScheduled: recovery?.reviewRequired !== true && Boolean(recovery?.nextAttemptAt),
          printStatus: document.statusOk && document.productCode === 1 ? 'PENDING' : 'NOT_APPLICABLE',
        };
      } else {
        inventory = await postAndLinkGatewayInventory({ document, warehouseId, leaseToken: foregroundLease });
      }
      result.inventoryStatus = inventory.status;
      if (inventory.packingGroupStatus) result.packingGroupStatus = inventory.packingGroupStatus;
      if (inventory.packingGroupError) result.packingGroupError = inventory.packingGroupError;
      if (inventory.packingGroupTransactionId) result.packingGroupTransactionId = inventory.packingGroupTransactionId;
      result.code = inventory.posted || inventory.status === 'NOT_APPLICABLE'
        ? null
        : inventory.status;
      result.message = inventory.message;
      result.printStatus = inventory.printStatus || 'NOT_APPLICABLE';
      if (result.printStatus === 'PENDING' && inventory.retryScheduled) result.awaitingRecoveredLabel = true;
      result.printJob = inventory.printJob || null;
      if (result.printStatus === 'READY') summary.printJobsReady += 1;
      if (result.printStatus === 'UNAVAILABLE') {
        summary.printJobsUnavailable += 1;
        summary.warnings.push(
          `recordId ${record.recordId} scale ${record.scaleNo}: inventory posted but label data is unavailable`,
        );
      }
      console.info('[gateway:inventory-result]', JSON.stringify({
        gatewayId: String(gatewayId),
        batchId: String(batch._id),
        recordId: record.recordId,
        scaleNo: record.scaleNo,
        productionId: String(document._id),
        inventoryStatus: inventory.status,
        posted: Boolean(inventory.posted),
        duplicate: Boolean(inventory.duplicate),
        printStatus: result.printStatus,
        printJobId: result.printJob?.jobId || null,
        inventoryMs: Math.round(performance.now() - inventoryStartedAt),
        message: inventory.message || null,
      }));
      if (inventory.posted) {
        if (!inventory.duplicate) summary.postedToInventory += 1;
      } else if (inventory.status === 'NOT_APPLICABLE') {
        summary.inventorySkipped += 1;
      } else {
        summary.inventoryPending += 1;
        summary.warnings.push(
          `recordId ${record.recordId} scale ${record.scaleNo}: ${inventory.message}`,
        );
      }
    } catch (error) {
      const message = String(error?.message || error).slice(0, 1000);
      result.code = error?.code || 'RECORD_PROCESSING_FAILED';
      result.message = message;
      if (document) {
        result.accepted = true;
        result.retryable = false;
        result.inventoryStatus = 'FAILED';
        result.printStatus = record?.productCode === 1 && record?.statusOk === true
          ? 'PENDING'
          : 'NOT_APPLICABLE';
        if (result.printStatus === 'PENDING') result.awaitingRecoveredLabel = true;
        summary.inventoryPending += 1;
        summary.warnings.push(`recordId ${result.recordId}: ${message}`);
        console.warn('[gateway:inventory-failed]', JSON.stringify({
          gatewayId: String(gatewayId),
          batchId: String(batch._id),
          recordId: result.recordId,
          productionId: String(document._id),
          code: result.code,
          message,
        }));
      } else {
        if (['INVALID_GATEWAY_DIMENSIONS', 'GATEWAY_EMPTY_BLANKET_WEIGHT'].includes(result.code)) result.retryable = false;
        summary.failed += 1;
        summary.errors.push(`recordId ${result.recordId || 'unknown'}: ${message}`);
        console.error('[gateway:record-rejected]', JSON.stringify({
          gatewayId: String(gatewayId),
          batchId: String(batch._id),
          recordId: result.recordId,
          code: result.code,
          message,
        }));
      }
    }
  }

  const accepted = recordResults.filter(row => row.accepted).length;
  const status = accepted === 0
    ? 'FAILED'
    : (summary.failed || summary.inventoryPending ? 'PARTIAL' : 'PROCESSED');
  await GatewayIngestBatch.updateOne(
    { _id: batch._id },
    {
      $set: {
        processingStatus: status,
        processingSummary: { ...summary, recordResults },
      },
    },
  );
  console.info('[gateway:batch-completed]', JSON.stringify({
    gatewayId: String(gatewayId),
    clientBatchId,
    batchId: String(batch._id),
    status,
    received: summary.received,
    inserted: summary.inserted,
    duplicates: summary.duplicates,
    postedToInventory: summary.postedToInventory,
    inventoryPending: summary.inventoryPending,
    failed: summary.failed,
    printJobsReady: summary.printJobsReady,
    printJobsUnavailable: summary.printJobsUnavailable,
  }));
  if (Object.values(campaignSummary).some(Boolean)) {
    const updated = await Campaign.updateOne(
      { _id: campaign._id, companyId, status: 'RUNNING' },
      {
        $inc: {
          totalBlanketRollsProduced: campaignSummary.blanketRolls,
          totalBulkKgProduced: campaignSummary.bulkKg,
          totalFiberProduced: campaignSummary.fiberKg,
          totalGoodFiberProduced: campaignSummary.goodFiberKg,
          totalRejectedFiber: campaignSummary.rejectedFiberKg,
        },
      },
    );
    if (!updated.matchedCount) {
      throw new AppError('Running Campaign disappeared during gateway processing', {
        statusCode: 409,
        code: 'CAMPAIGN_CHANGED',
      });
    }
  }
  return buildGatewayBatchResponse({
    gatewayId,
    batchId: batch._id,
    status,
    summary,
    recordResults,
  });
}

const pendingInventoryFilter = companyId => ({
  ...(companyId ? { companyId } : {}),
  inventoryPosted: false,
  $or: [
    { inventoryStatus: { $in: ['PENDING_MAPPING', 'FAILED'] } },
    { inventoryStatus: { $exists: false } },
  ],
});

const leaseAvailable = now => ({ $or: [
  { 'inventoryRecovery.leaseUntil': null },
  { 'inventoryRecovery.leaseUntil': { $lte: now } },
] });

const autoRecoveryFilter = now => ({
  ...pendingInventoryFilter(null),
  'inventoryRecovery.reviewRequired': { $ne: true },
  $and: [leaseAvailable(now), { $or: [
    { 'inventoryRecovery.nextAttemptAt': null },
    { 'inventoryRecovery.nextAttemptAt': { $lte: now } },
  ] }],
});

async function claimInventoryRecovery(document, filter) {
  const leaseToken = randomUUID();
  const claimed = await ProductionBlanketRoll.findOneAndUpdate(
    { _id: document._id, companyId: document.companyId, ...filter },
    { $set: { 'inventoryRecovery.leaseToken': leaseToken,
      'inventoryRecovery.leaseUntil': new Date(Date.now() + GATEWAY_POST_LEASE_MS) } },
    { new: true },
  ).lean();
  return claimed ? { document: claimed, leaseToken } : null;
}

const boundedLimit = (value, fallback = 100) =>
  Math.min(Math.max(Number(value) || fallback, 1), 500);

const roundWeight = value => Number(Number(value || 0).toFixed(3));

export async function listPendingGatewayInventory(companyId, { limit = 100, includeCampaigns = false } = {}) {
  const filter = pendingInventoryFilter(companyId);
  const [documents, total, campaigns] = await Promise.all([
    ProductionBlanketRoll.find(filter)
      .select('-inventoryRecovery.leaseToken -inventoryRecovery.alertPendingAt')
      .populate({ path: 'campaign', match: { companyId }, select: 'name status' })
      .populate({ path: 'itemId', match: { companyId }, select: 'sku name attributes baseUom catchUom' })
      .sort({ at: -1, _id: -1 })
      .limit(boundedLimit(limit))
      .lean(),
    ProductionBlanketRoll.countDocuments(filter),
    includeCampaigns ? Campaign.find({ companyId, status: 'RUNNING' }).select('_id name').lean() : null,
  ]);
  return {
    total,
    ...(includeCampaigns ? { campaigns } : {}),
    records: documents.map(document => ({
      ...document,
      weightKg: roundWeight(document.weightKg),
      requiresCampaign: !document.campaign?._id,
    })),
  };
}

async function replayCampaign(document, companyId, validCampaignIds, fallbackCampaign, actorId, leaseToken) {
  const originalCampaignId = document.campaign?._id || document.campaign;
  if (validCampaignIds.has(String(originalCampaignId))) return document;
  if (!fallbackCampaign) {
    const message = 'Original Campaign is unavailable; select a running Campaign before retrying';
    await recordGatewayInventoryResult(document, {
      status: 'FAILED', failureCode: 'GATEWAY_CAMPAIGN_REVIEW_REQUIRED', message,
    }, leaseToken);
    return { ...document, recoveryError: message };
  }
  const now = new Date();
  await ProductionBlanketRoll.updateOne(
    { _id: document._id, companyId, inventoryPosted: false, 'inventoryRecovery.leaseToken': leaseToken },
    {
      $set: {
        campaign: fallbackCampaign._id,
        'inventoryRecovery.campaignReassignedAt': now,
        'inventoryRecovery.campaignReassignedBy': actorId || null,
        'inventoryRecovery.campaignReassignedFrom': mongoose.isValidObjectId(originalCampaignId)
          ? originalCampaignId
          : null,
        'inventoryRecovery.campaignReassignedTo': fallbackCampaign._id,
      },
    },
  );
  return { ...document, campaign: fallbackCampaign._id };
}

export async function replayGatewayInventory({
  companyId,
  actorId = null,
  productionIds = [],
  fallbackCampaignId = null,
} = {}) {
  const uniqueIds = [...new Set((productionIds || []).map(String))];
  if (!uniqueIds.length || uniqueIds.length > 100 || uniqueIds.some(id => !mongoose.isValidObjectId(id))) {
    throw new AppError('Select between 1 and 100 valid gateway production records', {
      statusCode: 400,
      code: 'INVALID_GATEWAY_RECOVERY_SELECTION',
    });
  }
  let fallbackCampaign = null;
  if (fallbackCampaignId) {
    if (!mongoose.isValidObjectId(fallbackCampaignId)) {
      throw new AppError('Recovery Campaign is invalid', {
        statusCode: 400,
        code: 'INVALID_RECOVERY_CAMPAIGN',
      });
    }
    fallbackCampaign = await Campaign.findOne({
      _id: fallbackCampaignId,
      companyId,
      status: 'RUNNING',
    }).select('_id name').lean();
    if (!fallbackCampaign) {
      throw new AppError('Select a running Campaign for gateway recovery', {
        statusCode: 409,
        code: 'RUNNING_CAMPAIGN_REQUIRED',
      });
    }
  }
  const documents = await ProductionBlanketRoll.find({
    _id: { $in: uniqueIds },
    companyId,
    inventoryPosted: false,
  }).lean();
  const byId = new Map(documents.map(document => [String(document._id), document]));
  const campaignIds = documents
    .map(document => document.campaign)
    .filter(campaignId => mongoose.isValidObjectId(campaignId));
  const validCampaignIds = new Set((await Campaign.find({
    _id: { $in: campaignIds },
    companyId,
  }).distinct('_id')).map(String));
  const warehouseId = await resolveGatewayWarehouseId(companyId);
  const results = [];
  for (const productionId of uniqueIds) {
    const stored = byId.get(productionId);
    if (!stored) {
      results.push({
        productionId,
        posted: false,
        status: 'NOT_FOUND',
        message: 'Gateway production record was not found or is already posted',
      });
      continue;
    }
    const claim = await claimInventoryRecovery(stored, {
      inventoryPosted: false,
      $and: [leaseAvailable(new Date())],
    });
    if (!claim) {
      results.push({ productionId, posted: false, status: 'BUSY', message: 'Already posted or currently being retried.' });
      continue;
    }
    const { leaseToken } = claim;
    await ProductionBlanketRoll.updateOne(
      { _id: stored._id, companyId, inventoryPosted: false, 'inventoryRecovery.leaseToken': leaseToken },
      { $set: { 'inventoryRecovery.lastReplayAt': new Date(),
        'inventoryRecovery.lastReplayBy': actorId || null } },
    );
    const document = await replayCampaign(
      claim.document,
      companyId,
      validCampaignIds,
      fallbackCampaign,
      actorId,
      leaseToken,
    );
    if (document.recoveryError) {
      results.push({
        productionId,
        recordId: document.recordId,
        posted: false,
        status: 'FAILED',
        message: document.recoveryError,
      });
      continue;
    }
    const result = await postAndLinkGatewayInventory({ document, warehouseId, leaseToken });
    results.push({
      productionId,
      recordId: document.recordId,
      posted: Boolean(result.posted),
      status: result.status,
      duplicate: Boolean(result.duplicate),
      transactionId: result.transactionId || null,
      serialNo: result.serialNo || null,
      printStatus: result.printStatus || 'NOT_APPLICABLE',
      printJob: result.printJob || null,
      message: result.message || null,
    });
  }
  const summary = results.reduce((totals, result) => ({
    requested: totals.requested + 1,
    posted: totals.posted + (result.posted ? 1 : 0),
    failed: totals.failed + (!result.posted ? 1 : 0),
  }), { requested: 0, posted: 0, failed: 0 });
  console.info('[gateway:inventory-recovery]', JSON.stringify({
    companyId: String(companyId),
    actorId: actorId ? String(actorId) : null,
    fallbackCampaignId: fallbackCampaign?._id ? String(fallbackCampaign._id) : null,
    ...summary,
  }));
  return { summary, results };
}

export async function reconcilePendingGatewayInventory({ limit = 100, companyId = null } = {}) {
  const documents = await ProductionBlanketRoll.find({
    ...autoRecoveryFilter(new Date()),
    ...(companyId ? { companyId } : {}),
  })
    .sort({ inventoryLastAttemptAt: 1, at: -1, _id: -1 })
    .limit(boundedLimit(limit))
    .lean();
  const summary = { scanned: documents.length, posted: 0, pending: 0, failed: 0, claimed: 0 };
  const warehouseByCompany = new Map();
  for (const candidate of documents) {
    const claim = await claimInventoryRecovery(candidate, autoRecoveryFilter(new Date()));
    if (!claim) continue;
    summary.claimed += 1;
    const { document, leaseToken } = claim;
    const companyKey = String(document.companyId);
    try {
      if (!warehouseByCompany.has(companyKey)) {
        warehouseByCompany.set(companyKey, await resolveGatewayWarehouseId(document.companyId));
      }
      const result = await postAndLinkGatewayInventory({
        document,
        warehouseId: warehouseByCompany.get(companyKey),
        leaseToken,
      });
      if (result.posted) summary.posted += 1;
      else if (result.status === 'FAILED') summary.failed += 1;
      else summary.pending += 1;
    } catch (error) {
      await recordGatewayInventoryResult(document, gatewayFailureResult(error), leaseToken);
      summary.failed += 1;
    }
  }
  return summary;
}
