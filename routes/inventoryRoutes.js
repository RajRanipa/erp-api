import express from 'express';
import {
  createInventoryConversion,
  createBlanketPacking,
  createApprovedPacking,
  createApprovedPackingBatch,
  getPackingProducts,
  createInventoryIssue,
  createInventoryReceipt,
  createOpeningStockAdjustment,
  createInventoryTransfer,
  getInventoryStock,
  getStockFilters,
  getInventorySummary,
  getInventoryReceiptContext,
  getInventorySerials,
  getInventorySerialDetails,
  getScannedRollDetails,
  getBlanketStockPreview,
  submitBlanketStockAction,
  getBlanketQualityHolds,
  submitBlanketQualityDecision,
  getInventoryTransactions,
  getGatewayInventoryRecovery,
  replayGatewayInventoryRecords,
  rejectInventoryLot,
  rejectInventorySerial,
} from '../controllers/inventoryController.js';
import { getItemPackingOptions } from '../controllers/itemPackingOptionController.js';
import auth, { roleAuth } from '../middleware/authMiddleware.js';

const router = express.Router();

router.use(auth);
router.get('/summary', roleAuth('inventory:read'), getInventorySummary);
router.get('/receipt-context', roleAuth('inventory:receipt'), getInventoryReceiptContext);
router.get('/gateway-recovery', roleAuth('gateway:read'), getGatewayInventoryRecovery);
router.post(
  '/gateway-recovery/replay',
  roleAuth('gateway:read', 'gateway:replay'),
  replayGatewayInventoryRecords,
);
const readSalesPicker = roleAuth('salesorders:submit');
const readInventory = roleAuth('inventory:read');
const reviewBlanketStock = roleAuth('inventory:read', 'inventory:adjust');
router.post('/blanket-stock/preview', readInventory, getBlanketStockPreview);
router.post('/blanket-stock/actions', readInventory, submitBlanketStockAction);
router.get('/blanket-stock/holds', reviewBlanketStock, getBlanketQualityHolds);
router.post('/blanket-stock/holds/:id', reviewBlanketStock, submitBlanketQualityDecision);
router.get('/stock', (req, res, next) => (req.query.view === 'sales-picker' ? readSalesPicker : readInventory)(req, res, next), getInventoryStock);
router.get('/stock/filters', roleAuth('inventory:read'), getStockFilters);
router.get('/transactions', roleAuth('inventory:read'), getInventoryTransactions);
router.get('/serials', roleAuth('inventory:read'), getInventorySerials);
router.get('/serials/:serialNo/product', readInventory, getScannedRollDetails);
router.post('/serials/:serialNo/product/reject', roleAuth('inventory:read', 'inventory:adjust'), rejectInventorySerial);
router.get('/serials/:serialNo', readInventory, getInventorySerialDetails);
router.post('/receipts', roleAuth('inventory:receipt'), createInventoryReceipt);
router.post(
  '/opening-stock-adjustments',
  roleAuth('inventory:adjust'),
  createOpeningStockAdjustment,
);
router.post('/issues', roleAuth('inventory:issue'), createInventoryIssue);
router.post('/transfers', roleAuth('inventory:transfer'), createInventoryTransfer);
router.post('/conversions', roleAuth('inventory:repack'), createInventoryConversion);
router.get('/packing-options/:id', roleAuth('inventory:repack'), getItemPackingOptions);
router.get('/packing-products', roleAuth('inventory:repack'), getPackingProducts);
router.post('/packings', roleAuth('inventory:repack'), createApprovedPacking);
router.post('/packings/batch', roleAuth('inventory:read', 'inventory:repack'), createApprovedPackingBatch);
router.post('/blanket-packings', roleAuth('inventory:repack'), createBlanketPacking);
router.post('/lots/:id/reject', roleAuth('inventory:adjust'), rejectInventoryLot);

export default router;
