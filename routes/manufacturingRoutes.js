import express from 'express';
import {
  activateManufacturingRecipe,
  advanceBoardStage,
  createBoardDraw,
  createBoardSalesPlan,
  cancelBoardPlan,
  editBoardPlan,
  deleteBoardMix,
  createChoppingBatch,
  createManufacturingOrder,
  createManufacturingRecipe,
  deleteManufacturingRecipe,
  getBoardSalesDemand,
  getBoardIngredients,
  getBoardWorkDay,
  getChoppingBatches,
  getBomItemOptions,
  getManufacturingBoms,
  getOrderBomOptions,
  getManufacturingOrder,
  getManufacturingOrders,
  getManufacturingRecipe,
  getManufacturingRecipes,
  getMixingBatches,
  getMixingMaterialItems,
  getMixingReport,
  getMixingWarehouses,
  getPendingMixingBatches,
  getSalesProductionWork,
  packBoard,
  postMixingBatch,
  postBoardMix,
  postFurnaceFeed,
  recordBoardInspection,
  releaseManufacturingOrder,
  updateManufacturingRecipe,
} from '../controllers/manufacturingController.js';
import auth, { roleAuth } from '../middleware/authMiddleware.js';
import { permissionImplies } from '../services/accessControlService.js';

const router = express.Router();
const pickBomItems = (req, res, next) => {
  const { isOwner, permissions } = req.user;
  if (isOwner || permissionImplies(permissions, 'bom:create') || permissionImplies(permissions, 'bom:update')) {
    return next();
  }
  return res.status(403).json({ code: 'INSUFFICIENT_PERMISSION', message: 'BOM draft editing access is required.' });
};

router.use(auth);
router.get('/boms', roleAuth('bom:read'), getManufacturingBoms);
router.get('/recipes', roleAuth('bom:read'), getManufacturingRecipes);
router.post(['/boms', '/recipes'], roleAuth('bom:create'), createManufacturingRecipe);
router.get('/boms/item-options', pickBomItems, getBomItemOptions);
router.get(['/boms/:id', '/recipes/:id'], roleAuth('bom:read'), getManufacturingRecipe);
router.patch(['/boms/:id', '/recipes/:id'], roleAuth('bom:update'), updateManufacturingRecipe);
router.patch(['/boms/:id/activate', '/recipes/:id/activate'], roleAuth('bom:activate'), activateManufacturingRecipe);
router.delete(['/boms/:id', '/recipes/:id'], roleAuth('bom:delete'), deleteManufacturingRecipe);
router.get('/orders', getManufacturingOrders);
router.post('/orders', roleAuth('production:create'), createManufacturingOrder);
router.get('/orders/bom-options', roleAuth('production:create'), getOrderBomOptions);
router.get('/orders/board-sales-demand', roleAuth('board:orders:read'), getBoardSalesDemand);
router.get('/orders/sales-work', getSalesProductionWork);
router.get('/board-work/day', getBoardWorkDay);
router.get('/board-work/ingredients', roleAuth('board:mixing:read', 'board:mixing:create'), getBoardIngredients);
router.post('/board-work/mixes', roleAuth('board:mixing:create'), postBoardMix);
router.delete('/board-work/mixes/:id', roleAuth('board:mixing:delete'), deleteBoardMix);
router.post('/orders/board-sales-demand/:salesOrderId/plan', roleAuth('board:orders:read', 'board:plans:create'), createBoardSalesPlan);
router.get('/orders/:id', getManufacturingOrder);
router.patch('/orders/:id/board/plan', roleAuth('board:plans:update'), editBoardPlan);
router.delete('/orders/:id/board/plan', roleAuth('board:plans:delete'), cancelBoardPlan);
router.post('/orders/:id/release', releaseManufacturingOrder);
router.post('/orders/:id/board/draw', roleAuth('board:drawing:update'), createBoardDraw);
router.post('/orders/:id/board/advance', advanceBoardStage);
router.post('/orders/:id/board/inspect', roleAuth('board:quality:update'), recordBoardInspection);
router.post('/orders/:id/board/pack', roleAuth('board:packing:update'), packBoard);
router.get('/chopping-batches', roleAuth('production:read'), getChoppingBatches);
router.post('/chopping-batches', roleAuth('production:create'), createChoppingBatch);
router.get('/mixing-batches', roleAuth('production:read'), getMixingBatches);
router.get('/mixing-batches/items', roleAuth('production:read'), getMixingMaterialItems);
router.get('/mixing-batches/warehouses', roleAuth('production:read'), getMixingWarehouses);
router.get('/mixing-batches/report', roleAuth('production:read'), getMixingReport);
router.get('/mixing-batches/pending', roleAuth('production:read'), getPendingMixingBatches);
router.post('/mixing-batches', roleAuth('production:read', 'production:create'), postMixingBatch);
router.post('/mixing-batches/feed', roleAuth('production:read', 'production:create'), postFurnaceFeed);

export default router;
