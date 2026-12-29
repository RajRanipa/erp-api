import { listItemMasters } from '../services/itemMasterService.js';
import {
  inventorySummary,
  inventoryReceiptContext,
  listStock,
  listRollStockTotals,
  listStockCards,
  listBlanketStockByPacking,
  stockFilterOptions,
  listTransactions,
  listSerials,
  inventorySerialDetails,
  scannedRollDetails,
  rejectScannedRoll,
  postConversion,
  postIssue,
  postBlanketPacking,
  postApprovedPacking,
  postApprovedPackingBatch,
  postManualProductionReceipt,
  postOpeningStockAdjustment,
  transitionLotProcess,
  postTransfer,
} from '../services/inventoryService.js';
import { findSalesItems } from '../services/salesOrderService.js';
import { sendCreated, sendSuccess } from '../utils/apiResponse.js';
import { handleError } from '../utils/errorHandler.js';
import { actorIdFromRequest, companyIdFromRequest } from '../utils/companyRequestContext.js';
import { permissionImplies } from '../services/accessControlService.js';
import {
  listPendingGatewayInventory,
  replayGatewayInventory,
} from '../services/gatewayProductionService.js';
import {
  listBlanketQualityHolds,
  postBlanketStockAction,
  previewBlanketStock,
  resolveBlanketQualityHold,
} from '../services/blanketStockService.js';

export async function getInventorySerialDetails(req, res) {
  try {
    const data = await inventorySerialDetails(companyIdFromRequest(req), req.params.serialNo);
    res.set('Cache-Control', 'private, no-store');
    return sendSuccess(res, { data });
  } catch (error) {
    return handleError(res, error, req);
  }
}

export async function getScannedRollDetails(req, res) {
  try {
    const data = await scannedRollDetails(companyIdFromRequest(req), req.params.serialNo, {
      canAdjust: req.user.isOwner || permissionImplies(req.user.permissions, 'inventory:adjust'),
    });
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

const blanketStockRequest = handler => async (req, res) => {
  try {
    const data = await handler({
      ...req.user,
      companyId: companyIdFromRequest(req),
      actorId: actorIdFromRequest(req),
    }, req);
    res.set('Cache-Control', 'private, no-store');
    return sendSuccess(res, { data });
  } catch (error) {
    return handleError(res, error, req);
  }
};

export const getBlanketStockPreview = blanketStockRequest((actor, req) => previewBlanketStock(actor, req.body));
export const submitBlanketStockAction = blanketStockRequest((actor, req) => postBlanketStockAction(actor, idempotencyInput(req)));
export const getBlanketQualityHolds = blanketStockRequest((actor, req) => listBlanketQualityHolds(actor, req.query));
export const submitBlanketQualityDecision = blanketStockRequest((actor, req) => resolveBlanketQualityHold(actor, req.params.id, req.body));

export async function getInventoryStock(req, res) {
  try {
    const companyId = companyIdFromRequest(req);
    if (req.query.view === 'roll-totals') {
      return sendSuccess(res, { data: await listRollStockTotals(companyId) });
    }
    if (req.query.view === 'stock-cards') {
      return sendSuccess(res, { data: await listStockCards(companyId) });
    }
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
    const data = await listPendingGatewayInventory(companyIdFromRequest(req), {
      limit: req.query.limit,
      includeCampaigns: req.user.isOwner || permissionImplies(req.user.permissions, 'gateway:replay'),
    });
    res.set('Cache-Control', 'private, no-store');
    return sendSuccess(res, { data });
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

export async function getPackingProducts(req, res) {
  try {
    const companyId = companyIdFromRequest(req);
    const query = { limit: 40, search: req.query.search, searchMode: 'picker', view: 'picker',
      status: 'active', inventory: 'true', manufacturable: 'true' };
    const [finished, strips] = await Promise.all([
      listItemMasters(companyId, { ...query, itemClassCode: 'FINISHED_GOOD' }),
      listItemMasters(companyId, { ...query, familyCode: 'MODULE_STRIP' }),
    ]);
    const unique = new Map([...finished.data, ...strips.data].map(item => [String(item._id), item]));
    return sendSuccess(res, { data: [...unique.values()] });
  } catch (error) {
    return handleError(res, error, req);
  }
}

export const createApprovedPacking = (req, res) =>
  post(req, res, postApprovedPacking, 'Pack posted');

export async function createApprovedPackingBatch(req, res) {
  try {
    const data = await postApprovedPackingBatch(companyIdFromRequest(req), actorIdFromRequest(req), req.body);
    return (data.duplicate ? sendSuccess : sendCreated)(res, { data,
      message: data.duplicate ? 'Packing batch already posted' : 'Packing batch posted' });
  } catch (error) {
    return handleError(res, error, req);
  }
}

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

export const rejectInventorySerial = (req, res) => post(
  req, res, rejectScannedRoll, 'Scanned roll downgraded to rejected',
  { serialNo: req.params.serialNo, note: req.body?.note },
);
