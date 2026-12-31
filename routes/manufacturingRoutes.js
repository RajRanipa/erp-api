import express from 'express';
import {
  activateManufacturingRecipe,
  advanceBoardStage,
  createBoardDraw,
  createBoardSalesPlan,
  createChoppingBatch,
  createManufacturingOrder,
  createManufacturingRecipe,
  deleteManufacturingRecipe,
  getBoardSalesDemand,
  getBoardWorkDay,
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
router.get('/orders', roleAuth('production:read'), getManufacturingOrders);
router.post('/orders', roleAuth('production:create'), createManufacturingOrder);
router.get('/orders/bom-options', roleAuth('production:create'), getOrderBomOptions);
router.get('/orders/board-sales-demand', roleAuth('production:read'), getBoardSalesDemand);
router.get('/orders/sales-work', roleAuth('production:read'), getSalesProductionWork);
router.get('/board-work/day', roleAuth('production:read'), getBoardWorkDay);
router.post('/board-work/mixes', roleAuth('production:read', 'production:create'), postBoardMix);
router.post('/orders/board-sales-demand/:salesOrderId/plan', roleAuth('production:read', 'production:create'), createBoardSalesPlan);
router.get('/orders/:id', roleAuth('production:read'), getManufacturingOrder);
router.post('/orders/:id/release', roleAuth('production:update'), releaseManufacturingOrder);
router.post('/orders/:id/board/draw', roleAuth('production:update'), createBoardDraw);
router.post('/orders/:id/board/advance', roleAuth('production:update'), advanceBoardStage);
router.post('/orders/:id/board/inspect', roleAuth('production:update'), recordBoardInspection);
router.post('/orders/:id/board/pack', roleAuth('production:update'), packBoard);
router.post('/chopping-batches', roleAuth('production:create'), createChoppingBatch);
router.get('/mixing-batches', roleAuth('production:read'), getMixingBatches);
router.get('/mixing-batches/items', roleAuth('production:read'), getMixingMaterialItems);
router.get('/mixing-batches/warehouses', roleAuth('production:read'), getMixingWarehouses);
router.get('/mixing-batches/report', roleAuth('production:read'), getMixingReport);
router.get('/mixing-batches/pending', roleAuth('production:read'), getPendingMixingBatches);
router.post('/mixing-batches', roleAuth('production:read', 'production:create'), postMixingBatch);
router.post('/mixing-batches/feed', roleAuth('production:read', 'production:create'), postFurnaceFeed);

export default router;
