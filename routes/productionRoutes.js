import express from 'express';
import {
  getAllProduction,
  getProductionReportDay,
  getProductionReportNight,
  sentProductionReport,
} from '../controllers/productionController.js';
import Auth, { roleAuth } from '../middleware/authMiddleware.js';
import { asyncHandler } from '../middleware/apiMiddleware.js';
import { getProductionReportSettings, saveProductionReportSettings } from '../services/productionReportRecipients.js';
import { getProductionDay, getProductionNight } from '../services/productionReportService.js';
import { AppError } from '../utils/errorHandler.js';
import { DateTime } from 'luxon';

const router = express.Router();
router.use(Auth);
router.get('/', roleAuth('production:read'), asyncHandler(getAllProduction));
router.get('/day', roleAuth('production:read'), asyncHandler(getProductionReportDay));
router.get('/night', roleAuth('production:read'), asyncHandler(getProductionReportNight));
router.get('/shift-report', roleAuth('production:read'), asyncHandler(async (req, res) => {
  const { shift, date } = req.query;
  if (!['DAY', 'NIGHT'].includes(shift) || typeof date !== 'string'
    || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !DateTime.fromISO(date, { zone: 'Asia/Kolkata' }).isValid) {
    throw new AppError('Choose a shift and valid report date (YYYY-MM-DD).', { statusCode: 400, code: 'INVALID_REPORT_RANGE' });
  }
  if (!req.user.companyId) throw new AppError('An active company is required.', { statusCode: 403 });
  const report = await (shift === 'DAY' ? getProductionDay : getProductionNight)(date, req.user.companyId);
  res.json({ data: { shift, date, ...report } });
}));
router.get('/report-recipients', roleAuth('notifications:production:manage'), asyncHandler(async (req, res) => {
  res.json({ data: await getProductionReportSettings(req.user.companyId) });
}));
router.put('/report-recipients', roleAuth('notifications:production:manage'), asyncHandler(async (req, res) => {
  res.json({ data: await saveProductionReportSettings(req.user.companyId, req.user.userId, req.body?.recipientIds) });
}));
router.post('/send-report', roleAuth('production:read'), asyncHandler(sentProductionReport));

export default router;
