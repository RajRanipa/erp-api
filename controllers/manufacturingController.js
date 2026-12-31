import mongoose from 'mongoose';
import {
  activateRecipe,
  advanceBoardLot,
  createProductionOrder,
  createRecipe,
  deleteDraftRecipe,
  drawBoard,
  getProductionOrder,
  getRecipe,
  inspectBoardLot,
  listBoardSalesDemand,
  listBomGroups,
  listOrderBomOptions,
  listProductionOrders,
  listRecipes,
  listSalesProductionWork,
  packBoardLot,
  planBoardSalesLine,
  processChopping,
  releaseProductionOrder,
  updateRecipe,
} from '../services/manufacturingService.js';
import { sendCreated, sendSuccess } from '../utils/apiResponse.js';
import { listItemMasters } from '../services/itemMasterService.js';
import { AppError, handleError } from '../utils/errorHandler.js';
import { boardWorkDay, recordBoardMix } from '../services/boardWorkService.js';
import { findMixingMaterialItems, listMixingWarehouses } from '../services/campaignOperationsService.js';
import {
  createMixingBatch, getMixingBatchReport, listMixingBatches, listPendingMixingBatches, recordFurnaceFeed,
} from '../services/mixingBatchService.js';

const fail = (message, statusCode = 400, code = 'MANUFACTURING_REQUEST_INVALID') =>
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
const requestInput = req => ({
  ...req.body,
  idempotencyKey: String(
    req.get('Idempotency-Key') || req.body?.idempotencyKey || ''
  ).trim() || undefined,
});

const execute = handler => async (req, res) => {
  try {
    return await handler(req, res);
  } catch (error) {
    return handleError(res, error, req);
  }
};

const legacyBomResponse = req => ({ legacy: req.path.toLowerCase().startsWith('/recipes') });
const bomIdFromRequest = req => {
  if (!mongoose.isObjectIdOrHexString(req.params.id)) throw fail('Invalid BOM revision ID', 400, 'INVALID_BOM_ID');
  return req.params.id;
};

export const createManufacturingRecipe = execute(async (req, res) => {
  const companyId = companyIdFromRequest(req);
  const id = await createRecipe(companyId, actorIdFromRequest(req), req.body);
  return sendCreated(res, {
    data: await getRecipe(companyId, id, legacyBomResponse(req)),
    message: 'BOM saved as draft',
  });
});

export const activateManufacturingRecipe = execute(async (req, res) => {
  const companyId = companyIdFromRequest(req);
  const id = await activateRecipe(companyId, bomIdFromRequest(req), actorIdFromRequest(req));
  return sendSuccess(res, {
    data: await getRecipe(companyId, id, legacyBomResponse(req)),
    message: 'BOM activated',
  });
});

export const updateManufacturingRecipe = execute(async (req, res) => {
  const companyId = companyIdFromRequest(req);
  const id = await updateRecipe(companyId, bomIdFromRequest(req), actorIdFromRequest(req), req.body);
  return sendSuccess(res, {
    data: await getRecipe(companyId, id, legacyBomResponse(req)),
    message: 'BOM draft updated',
  });
});

export const deleteManufacturingRecipe = execute(async (req, res) => {
  await deleteDraftRecipe(companyIdFromRequest(req), bomIdFromRequest(req));
  return sendSuccess(res, { message: 'Draft BOM deleted' });
});

export const getManufacturingRecipe = execute(async (req, res) =>
  sendSuccess(res, {
    data: await getRecipe(companyIdFromRequest(req), bomIdFromRequest(req), legacyBomResponse(req)),
  }));

export const getManufacturingBoms = execute(async (req, res) =>
  sendSuccess(res, { data: await listBomGroups(companyIdFromRequest(req), req.query) }));

export const getManufacturingRecipes = execute(async (req, res) =>
  sendSuccess(res, { data: await listRecipes(companyIdFromRequest(req), req.query, { legacy: true }) }));

export const getBomItemOptions = execute(async (req, res) => {
  const { kind, search, limit, cursor } = req.query;
  if (kind !== 'output' && kind !== 'component') throw fail('Select an output or component item picker.', 400, 'INVALID_BOM_PICKER');
  const filters = kind === 'output'
    ? { manufacturable: 'true', status: 'approved,active,blocked' }
    : { consumable: 'true', status: 'active' };
  const { data, meta } = await listItemMasters(companyIdFromRequest(req), {
    ...filters, search, searchMode: 'picker', view: 'picker', limit, cursor,
  });
  return sendSuccess(res, { data, meta });
});

export const getOrderBomOptions = execute(async (req, res) =>
  sendSuccess(res, { data: await listOrderBomOptions(companyIdFromRequest(req), req.query) }));

export const createManufacturingOrder = execute(async (req, res) =>
  sendCreated(res, {
    data: await createProductionOrder(
      companyIdFromRequest(req),
      actorIdFromRequest(req),
      req.body,
    ),
    message: 'Production Order created as Draft',
  }));

export const getManufacturingOrders = execute(async (req, res) =>
  sendSuccess(res, {
    data: await listProductionOrders(companyIdFromRequest(req), req.query),
  }));

export const getBoardSalesDemand = execute(async (req, res) =>
  sendSuccess(res, { data: await listBoardSalesDemand(companyIdFromRequest(req), req.query) }));

export const getSalesProductionWork = execute(async (req, res) =>
  sendSuccess(res, { data: await listSalesProductionWork(companyIdFromRequest(req), req.query) }));

export const getBoardWorkDay = execute(async (req, res) =>
  sendSuccess(res, { data: await boardWorkDay(companyIdFromRequest(req), req.query.date) }));

export const postBoardMix = execute(async (req, res) =>
  sendCreated(res, { data: await recordBoardMix(companyIdFromRequest(req), actorIdFromRequest(req), requestInput(req)),
    message: 'Board mix recorded and ingredients issued' }));

export const createBoardSalesPlan = execute(async (req, res) => {
  const { order, duplicate } = await planBoardSalesLine(
    companyIdFromRequest(req), req.params.salesOrderId, actorIdFromRequest(req), requestInput(req),
  );
  return (duplicate ? sendSuccess : sendCreated)(res, {
    data: order,
    message: duplicate ? 'Board production already planned' : 'Board production planned as Draft',
  });
});

export const getManufacturingOrder = execute(async (req, res) =>
  sendSuccess(res, {
    data: await getProductionOrder(companyIdFromRequest(req), req.params.id),
  }));

export const releaseManufacturingOrder = execute(async (req, res) =>
  sendSuccess(res, {
    data: await releaseProductionOrder(
      companyIdFromRequest(req),
      req.params.id,
      actorIdFromRequest(req),
      requestInput(req),
    ),
    message: 'Production order released',
  }));

export const createBoardDraw = execute(async (req, res) =>
  sendSuccess(res, {
    data: await drawBoard(
      companyIdFromRequest(req),
      req.params.id,
      actorIdFromRequest(req),
      requestInput(req),
    ),
    message: 'Board draw recorded as WIP',
  }));

export const advanceBoardStage = execute(async (req, res) =>
  sendSuccess(res, {
    data: await advanceBoardLot(
      companyIdFromRequest(req),
      req.params.id,
      actorIdFromRequest(req),
      requestInput(req),
    ),
    message: 'Board process stage updated',
  }));

export const recordBoardInspection = execute(async (req, res) =>
  sendSuccess(res, {
    data: await inspectBoardLot(
      companyIdFromRequest(req),
      req.params.id,
      actorIdFromRequest(req),
      requestInput(req),
    ),
    message: 'Board inspection posted',
  }));

export const packBoard = execute(async (req, res) =>
  sendSuccess(res, {
    data: await packBoardLot(
      companyIdFromRequest(req),
      req.params.id,
      actorIdFromRequest(req),
      requestInput(req),
    ),
    message: 'Board packed and released to available stock',
  }));

export const createChoppingBatch = execute(async (req, res) =>
  sendCreated(res, {
    data: await processChopping(
      companyIdFromRequest(req),
      actorIdFromRequest(req),
      requestInput(req),
    ),
    message: 'Chopping batch posted with complete input/output genealogy',
  }));

export const getMixingBatches = execute(async (req, res) =>
  sendSuccess(res, { data: await listMixingBatches(companyIdFromRequest(req), req.query) }));

export const getMixingMaterialItems = execute(async (req, res) =>
  sendSuccess(res, { data: await findMixingMaterialItems(companyIdFromRequest(req), req.query) }));

export const getMixingWarehouses = execute(async (req, res) =>
  sendSuccess(res, { data: await listMixingWarehouses(companyIdFromRequest(req)) }));

export const postMixingBatch = execute(async (req, res) =>
  sendCreated(res, {
    data: await createMixingBatch(
      companyIdFromRequest(req), actorIdFromRequest(req), req.get('Idempotency-Key'), req.body || {},
    ),
    message: 'Mixing batch recorded',
  }));

export const getMixingReport = execute(async (req, res) =>
  sendSuccess(res, { data: await getMixingBatchReport(companyIdFromRequest(req), req.query) }));

export const getPendingMixingBatches = execute(async (req, res) =>
  sendSuccess(res, { data: await listPendingMixingBatches(companyIdFromRequest(req), req.query) }));

export const postFurnaceFeed = execute(async (req, res) =>
  sendCreated(res, {
    data: await recordFurnaceFeed(
      companyIdFromRequest(req), actorIdFromRequest(req), req.get('Idempotency-Key'), req.body || {},
    ),
    message: 'Furnace feed recorded',
  }));
