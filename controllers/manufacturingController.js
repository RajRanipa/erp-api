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
  listChoppingBatches,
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
  updateBoardDraft,
} from '../services/manufacturingService.js';
import { sendCreated, sendSuccess } from '../utils/apiResponse.js';
import { listItemMasters } from '../services/itemMasterService.js';
import { AppError, handleError } from '../utils/errorHandler.js';
import { boardStages, boardStageProcesses, hasPermission, productionOrderIsBoard, requirePermission } from '../services/boardAccess.js';
import { boardWorkDay, listBoardIngredients, recordBoardMix, voidBoardMix } from '../services/boardWorkService.js';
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
const stageOrder = (order, stage) => {
  if (!stage) return order;
  const { materials, operations, materialValue, ...summary } = order;
  return { ...summary, outputLotIds: (order.outputLotIds || []).filter(lot =>
    boardStageProcesses[stage].includes(lot.processStatus)) };
};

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

export const getManufacturingOrders = execute(async (req, res) => {
  const companyId = companyIdFromRequest(req);
  const family = String(req.query.outputFamilyCode || '').trim().toUpperCase();
  const stage = req.query.boardStage;
  const mayReadBoard = hasPermission(req.user, 'board:plans:read');
  const mayReadOthers = hasPermission(req.user, 'production:read');
  if (stage !== undefined && (family !== 'BOARD' || typeof stage !== 'string' || !Object.hasOwn(boardStages, stage))) {
    throw fail('Choose a valid Board production stage.', 400, 'INVALID_BOARD_STAGE');
  }
  if (stage) requirePermission(req.user, `board:${boardStages[stage]}:read`);
  else if (family === 'BOARD' || (!family && !mayReadOthers)) requirePermission(req.user, 'board:plans:read');
  else requirePermission(req.user, 'production:read');
  const orders = await listProductionOrders(companyId, {
    ...req.query, outputFamilyCode: family || (mayReadOthers ? undefined : 'BOARD'),
  }, { excludeBoard: !mayReadBoard });
  return sendSuccess(res, { data: stage ? orders.map(order => stageOrder(order, stage)) : orders });
});

export const getBoardSalesDemand = execute(async (req, res) =>
  sendSuccess(res, { data: await listBoardSalesDemand(companyIdFromRequest(req), req.query) }));

export const getSalesProductionWork = execute(async (req, res) => {
  const family = String(req.query.family ?? 'BOARD').trim().toUpperCase();
  requirePermission(req.user, family === 'BOARD' ? 'board:orders:read' : 'production:read');
  return sendSuccess(res, { data: await listSalesProductionWork(companyIdFromRequest(req), { ...req.query, family }) });
});

export const getBoardWorkDay = execute(async (req, res) => {
  const mixingOnly = req.query.view === 'mixing';
  requirePermission(req.user, mixingOnly ? 'board:mixing:read' : 'board:reports:read');
  return sendSuccess(res, { data: await boardWorkDay(companyIdFromRequest(req), req.query.date, { mixingOnly }) });
});

export const getBoardIngredients = execute(async (req, res) => {
  const { data, meta } = await listBoardIngredients(companyIdFromRequest(req), req.query);
  return sendSuccess(res, { data, meta });
});

export const postBoardMix = execute(async (req, res) =>
  sendCreated(res, { data: await recordBoardMix(companyIdFromRequest(req), actorIdFromRequest(req), requestInput(req)),
    message: 'Board mix recorded and ingredients issued' }));

export const deleteBoardMix = execute(async (req, res) =>
  sendSuccess(res, { data: await voidBoardMix(companyIdFromRequest(req), actorIdFromRequest(req), req.params.id, req.body),
    message: 'Board mix voided and ingredients restored' }));

export const editBoardPlan = execute(async (req, res) =>
  sendSuccess(res, { data: await updateBoardDraft(companyIdFromRequest(req), req.params.id, actorIdFromRequest(req), req.body),
    message: 'Board draft updated' }));

export const cancelBoardPlan = execute(async (req, res) =>
  sendSuccess(res, { data: await updateBoardDraft(companyIdFromRequest(req), req.params.id, actorIdFromRequest(req), {}, { cancel: true }),
    message: 'Board draft cancelled' }));

export const createBoardSalesPlan = execute(async (req, res) => {
  const { order, duplicate } = await planBoardSalesLine(
    companyIdFromRequest(req), req.params.salesOrderId, actorIdFromRequest(req), requestInput(req),
  );
  return (duplicate ? sendSuccess : sendCreated)(res, {
    data: order,
    message: duplicate ? 'Board production already planned' : 'Board production planned as Draft',
  });
});

export const getManufacturingOrder = execute(async (req, res) => {
  const companyId = companyIdFromRequest(req);
  const board = await productionOrderIsBoard(companyId, req.params.id);
  const stage = req.query.boardStage;
  if (board && stage !== undefined) {
    if (!Object.hasOwn(boardStages, stage) || typeof stage !== 'string') throw fail('Choose a valid Board production stage.');
    requirePermission(req.user, `board:${boardStages[stage]}:read`);
  } else requirePermission(req.user, board ? 'board:plans:read' : 'production:read');
  return sendSuccess(res, { data: stageOrder(await getProductionOrder(companyId, req.params.id), board ? stage : undefined) });
});

export const releaseManufacturingOrder = execute(async (req, res) => {
  const companyId = companyIdFromRequest(req);
  const board = await productionOrderIsBoard(companyId, req.params.id);
  requirePermission(req.user, board ? 'board:plans:release' : 'production:update');
  return sendSuccess(res, {
    data: await releaseProductionOrder(
      companyIdFromRequest(req),
      req.params.id,
      actorIdFromRequest(req),
      requestInput(req),
    ),
    message: 'Production order released',
  });
});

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

export const advanceBoardStage = execute(async (req, res) => {
  const target = String(req.body?.toProcessStatus || '').trim().toUpperCase();
  if (!['DRYING', 'DRIED_AWAITING_QC', 'EDGED'].includes(target)) throw fail('Choose a valid Board stage.');
  requirePermission(req.user, target === 'EDGED' ? 'board:edging:update' : 'board:drying:update');
  return sendSuccess(res, {
    data: await advanceBoardLot(
      companyIdFromRequest(req),
      req.params.id,
      actorIdFromRequest(req),
      requestInput(req),
    ),
    message: 'Board process stage updated',
  });
});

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

export const getChoppingBatches = execute(async (req, res) =>
  sendSuccess(res, { data: await listChoppingBatches(companyIdFromRequest(req), req.query) }));

export const createChoppingBatch = execute(async (req, res) => {
  const data = await processChopping(companyIdFromRequest(req), actorIdFromRequest(req), requestInput(req));
  return sendCreated(res, { data, message: data.transaction ? 'Chopping stock posted' : 'Chopped weight recorded' });
});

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
