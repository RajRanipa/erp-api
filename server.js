import express from 'express';
import dotenv from 'dotenv';
import connectDB from './config/db.js';
import mongoose from 'mongoose';
import { ensureRunningCampaignIndex } from './models/Campaign.js';
import ElectricityReading from './models/ElectricityReading.js';
import mobilePushRoutes from './routes/mobilePushRoutes.js';
import mobileOrderWorkRoutes from './routes/mobileOrderWorkRoutes.js';
import { startMobilePushWorker } from './services/mobilePushService.js';
import { startOperationsAlertWorker } from './services/operationsAlertService.js';
import { startInventoryAlertWorker } from './services/inventoryAlertWorker.js';
import InventoryAlertCheck from './models/InventoryAlertCheck.js';
import BlanketQualityHold from './models/BlanketQualityHold.js';
import BlanketStockAction from './models/BlanketStockAction.js';
import ApprovedPackingBatch from './models/ApprovedPackingBatch.js';
import ChoppingBatch from './models/ChoppingBatch.js';
import ProductionOrder from './models/ProductionOrder.js';
import { migrateLegacyBomPermissions, syncPermissionCatalog } from './services/accessControlService.js';
import cors from 'cors';
import authRoutes from './routes/authRoutes.js';
import chalk from 'chalk';
import cookieParser from 'cookie-parser';
import path from 'path';

import productionRoutes from './routes/productionRoutes.js';
import campaignRoutes from './routes/campaignRoutes.js';
import electricityRoutes from './routes/electricityRoutes.js';
import partyRouter from './routes/partyRoutes.js';
import warehouseRoutes from './routes/warehouseRoutes.js'
import itemMasterRoutes from './routes/itemMasterRoutes.js';
import inventoryRoutes from './routes/inventoryRoutes.js';
import dispatchRoutes from './routes/dispatchRoutes.js';
import salesOrderRoutes from './routes/salesOrderRoutes.js';
import salesRoutes from './routes/salesRoutes.js';
import manufacturingRoutes from './routes/manufacturingRoutes.js';
import companyRoutes from './routes/companyRoutes.js'
import uploadRoutes from './routes/uploadRoutes.js';
import procurementRoutes from './routes/procurementRoutes.js';
import gatewayRoutes from './routes/gatewayRoutes.js';
import gatewayAuthRoutes from './routes/gatewayAuthRoutes.js';
import { inviteRoutes, inviteAuthRoutes, settingRoutes} from './routes/usersRoutes.js';
import { fileURLToPath } from 'url';
import permissionsRoute from './routes/permissionsRoute.js';
import { startReportScheduler } from './services/scheduler.js';
import { startGatewayInventoryReconciler } from './services/gatewayInventoryReconciler.js';
import { startGatewayPackingWorker } from './services/gatewayPackingWorker.js';
import { apiContext } from './middleware/apiMiddleware.js';
import { backendHealthMiddleware } from './middleware/backendHealthMiddleware.js';
import { backendIncidentsEnabled, watchBackendDatabase } from './services/backendIncidentService.js';
import { readyz } from './controllers/readinessController.js';
import securityProbeGuard from './middleware/securityProbeGuard.js';
import { expressErrorHandler, notFoundHandler } from './utils/errorHandler.js';

// after all routes:
// Load env variables
dotenv.config();

// Fail startup before accepting traffic if the database is unavailable.
await connectDB();
await ensureRunningCampaignIndex();
await ElectricityReading.createIndexes();
await InventoryAlertCheck.init();
await Promise.all([BlanketQualityHold.init(), BlanketStockAction.init(), ApprovedPackingBatch.init(), ProductionOrder.init(), ChoppingBatch.createIndexes()]);
if (backendIncidentsEnabled()) watchBackendDatabase(mongoose.connection);
await syncPermissionCatalog({ count: false });
await migrateLegacyBomPermissions();
startMobilePushWorker();
startInventoryAlertWorker();
startOperationsAlertWorker();

// Initialize Express app
const app = express();
app.disable('x-powered-by');
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);

// Robust path resolution for uploads directory
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const cwd = process.cwd();
// If started from backend-api, use that; otherwise use <root>/backend-api
const uploadsBase = path.basename(cwd) === 'backend-api' ? cwd : path.join(cwd, 'backend-api');
const uploadsDir = path.join(uploadsBase, 'uploads');
// console.log('[Static] Serving /uploads from:', uploadsDir);
app.use(apiContext);
app.use(backendHealthMiddleware);
app.use(securityProbeGuard);
app.use('/uploads', express.static(uploadsDir));

app.use(cors({
  origin: process.env.CLIENT_URL,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'X-Request-ID',
    'Idempotency-Key',
  ],
  exposedHeaders: ['X-Request-ID', 'Server-Timing', 'Timing-Allow-Origin'],
  credentials: true,
}));
app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '2mb' }));
app.use(cookieParser());

app.get('/readyz', readyz);
app.get('/', (req, res) => {
  res.json({
    message: 'Backend server is running.',
    data: {
      service: 'orient-erp-api',
      environment: process.env.NODE_ENV || 'development',
    },
  });
});

// Use routes
app.use('/auth',authRoutes); // This makes the route http://localhost:5000/api/send-contact-email
app.use('/api/campaigns', campaignRoutes);
app.use('/api/electricity', electricityRoutes);
app.use('/api/parties', partyRouter);
app.use('/api/warehouses', warehouseRoutes);
app.use('/api/item-master', itemMasterRoutes);
app.use('/api/inventory', inventoryRoutes);
app.use('/api/dispatch', dispatchRoutes);
app.use('/api/mobile/push-device', mobilePushRoutes);
app.use('/api/mobile/order-work', mobileOrderWorkRoutes);
app.use('/api/sales-orders', salesOrderRoutes);
app.use('/api/sales', salesRoutes);
app.use('/api/manufacturing', manufacturingRoutes);
app.use('/api/company', companyRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/api/procurement', procurementRoutes);
app.use('/api/users', inviteRoutes);
app.use('/api/permissions', permissionsRoute);
app.use('/api/myaccount', settingRoutes);
app.use('/api/production', productionRoutes);
app.use('/', inviteAuthRoutes);
// /api/gateway/blanket/production
app.use("/auth/gateway", gatewayAuthRoutes); 
app.use("/gateway", gatewayRoutes); 
// Start server
await startReportScheduler();
startGatewayInventoryReconciler();
startGatewayPackingWorker();


app.use(notFoundHandler);
app.use(expressErrorHandler);

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(chalk.green(`🚀 Server running on http://localhost:${PORT}`));
});

// // Start IMAP bounce watcher (optional; runs only if creds are present)
// (async () => {
//   try {
//     if (process.env.MAIL_FROM && process.env.SMTP_PASS) {
//       await startBounceWatcher(console);
//     } else {
//       console.warn('IMAP credentials missing — bounce watcher not started.');
//     }
//   } catch (e) {
//     console.error('Bounce watcher failed to start:', e);
//   }
// })();
