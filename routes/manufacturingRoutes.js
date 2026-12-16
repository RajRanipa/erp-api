import express from 'express';
import {
  activateManufacturingRecipe,
  advanceBoardStage,
  createBoardDraw,
  createChoppingBatch,
  createManufacturingOrder,
  createManufacturingRecipe,
  getManufacturingBoms,
  getManufacturingOrder,
  getManufacturingOrders,
  getManufacturingRecipe,
  getManufacturingRecipes,
  getMixingBatches,
  getMixingMaterialItems,
  getMixingReport,
  getMixingWarehouses,
  getPendingMixingBatches,
  packBoard,
  postMixingBatch,
  postFurnaceFeed,
  recordBoardInspection,
  releaseManufacturingOrder,
  updateManufacturingRecipe,
} from '../controllers/manufacturingController.js';
import auth, { roleAuth } from '../middleware/authMiddleware.js';

const router = express.Router();

router.use(auth);
router.get('/boms', roleAuth('production:read'), getManufacturingBoms);
router.get('/recipes', roleAuth('production:read'), getManufacturingRecipes);
router.post(['/boms', '/recipes'], roleAuth('production:create'), createManufacturingRecipe);
router.get(['/boms/:id', '/recipes/:id'], roleAuth('production:read'), getManufacturingRecipe);
router.patch(['/boms/:id', '/recipes/:id'], roleAuth('production:create'), updateManufacturingRecipe);
router.patch(['/boms/:id/activate', '/recipes/:id/activate'], roleAuth('production:update'), activateManufacturingRecipe);
router.get('/orders', roleAuth('production:read'), getManufacturingOrders);
router.post('/orders', roleAuth('production:create'), createManufacturingOrder);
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
