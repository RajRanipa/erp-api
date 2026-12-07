import mongoose from 'mongoose';
import {
  inventorySummary,
  inventoryReceiptContext,
  listStock,
  listBlanketStockByPacking,
  stockFilterOptions,
  listTransactions,
  listSerials,
  inventorySerialDetails,
  postConversion,
  postIssue,
  postBlanketPacking,
  postManualProductionReceipt,
  postOpeningStockAdjustment,
  transitionLotProcess,
  postTransfer,
} from '../services/inventoryService.js';
import { findSalesItems } from '../services/salesOrderService.js';
import { sendCreated, sendSuccess } from '../utils/apiResponse.js';
import { AppError, handleError } from '../utils/errorHandler.js';
import {
  listPendingGatewayInventory,
  replayGatewayInventory,
} from '../services/gatewayProductionService.js';

const fail = (message, statusCode = 400, code = 'INVENTORY_REQUEST_INVALID') =>
  new AppError(message, { statusCode, code });

const companyIdFromRequest = req => {
  const companyId = req.user?.companyId || req.user?.company?._id || req.user?.company;
  if (!mongoose.isValidObjectId(companyId)) {
    throw fail('A valid company context is required', 401, 'COMPANY_CONTEXT_REQUIRED');
  }
  return companyId;
};

const actorIdFromRequest = req =>
  req.user?.userId || req.user?.id || req.user?._id || null;

export async function getInventorySerialDetails(req, res) {
  try {
    const data = await inventorySerialDetails(companyIdFromRequest(req), req.params.serialNo);
    res.set('Cache-Control', 'private, no-store');
    return sendSuccess(res, { data });
  } catch (error) {
    return handleError(res, error, req);
  }
}

const idempotencyInput = req => ({
  ...req.body,
  idempotencyKey: String(
    req.get('Idempotency-Key') || req.body?.idempotencyKey || ''
  ).trim(),
});

export async function getInventoryStock(req, res) {
  try {
    const companyId = companyIdFromRequest(req);
    const data = req.query.view === 'sales-picker' ? await findSalesItems({ companyId }, req.query.search)
      : req.query.view === 'packing' ? await listBlanketStockByPacking(companyId, req.query)
      : await listStock(companyId, req.query);
    return sendSuccess(res, { data });
  } catch (error) {
    return handleError(res, error, req);
  }
}

export async function getStockFilters(req, res) {
  try {
    return sendSuccess(res, { data: await stockFilterOptions(companyIdFromRequest(req)) });
  } catch (error) {
    return handleError(res, error, req);
  }
}

export async function getInventoryTransactions(req, res) {
  try {
    return sendSuccess(res, {
      data: await listTransactions(companyIdFromRequest(req), req.query),
    });
  } catch (error) {
    return handleError(res, error, req);
  }
}

export async function getInventorySerials(req, res) {
  try {
    // console.log("req - ", req.query, companyIdFromRequest(req));
    return sendSuccess(res, {
      data: await listSerials(companyIdFromRequest(req), req.query),
    });
  } catch (error) {
    return handleError(res, error, req);
  }
}

export async function getInventorySummary(req, res) {
  try {
    return sendSuccess(res, {
      data: await inventorySummary(companyIdFromRequest(req)),
    });
  } catch (error) {
    return handleError(res, error, req);
  }
}

export async function getInventoryReceiptContext(req, res) {
  try {
    return sendSuccess(res, {
      data: await inventoryReceiptContext(companyIdFromRequest(req)),
    });
  } catch (error) {
    return handleError(res, error, req);
  }
}

export async function getGatewayInventoryRecovery(req, res) {
  try {
    return sendSuccess(res, {
      data: await listPendingGatewayInventory(companyIdFromRequest(req), req.query),
    });
  } catch (error) {
    return handleError(res, error, req);
  }
}

export async function replayGatewayInventoryRecords(req, res) {
  try {
    const result = await replayGatewayInventory({
      companyId: companyIdFromRequest(req),
      actorId: actorIdFromRequest(req),
      productionIds: req.body?.productionIds,
      fallbackCampaignId: req.body?.fallbackCampaignId || null,
    });
    return sendSuccess(res, {
      data: result,
      message: result.summary.failed
        ? `${result.summary.posted} gateway record(s) posted; ${result.summary.failed} still need attention`
        : `${result.summary.posted} gateway record(s) posted to inventory`,
    });
  } catch (error) {
    return handleError(res, error, req);
  }
}

async function post(req, res, operation, message, suppliedInput = null) {
  try {
    const result = await operation(
      companyIdFromRequest(req),
      actorIdFromRequest(req),
      suppliedInput || idempotencyInput(req),
    );
    const sender = result.duplicate ? sendSuccess : sendCreated;
    return sender(res, {
      data: result.transaction,
      message: result.duplicate ? `${message} already posted` : message,
      meta: { duplicate: result.duplicate, serials: result.serials || [] },
    });
  } catch (error) {
    return handleError(res, error, req);
  }
}

export const createInventoryReceipt = (req, res) =>
  post(req, res, postManualProductionReceipt, 'Manual production receipt posted');

export const createOpeningStockAdjustment = (req, res) =>
  post(req, res, postOpeningStockAdjustment, 'Opening stock adjustment posted');

export const createInventoryIssue = (req, res) =>
  post(req, res, postIssue, 'Inventory issue posted');

export const createInventoryTransfer = (req, res) =>
  post(req, res, postTransfer, 'Inventory transfer posted');

export const createInventoryConversion = (req, res) =>
  post(req, res, postConversion, 'Inventory conversion posted');

export const createBlanketPacking = (req, res) =>
  post(req, res, postBlanketPacking, 'Blanket packing posted');

export const rejectInventoryLot = (req, res) =>
  post(
    req,
    res,
    transitionLotProcess,
    'Inventory lot downgraded to rejected',
    {
      ...idempotencyInput(req),
      lotId: req.params.id,
      toProcessStatus: 'REJECTED',
      toQualityStatus: 'REJECTED',
    },
  );
