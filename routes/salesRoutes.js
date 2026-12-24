import express from 'express';
import auth, { roleAuth } from '../middleware/authMiddleware.js';
import { permissionImplies } from '../services/accessControlService.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { handleError } from '../utils/errorHandler.js';
import { SalesBook } from '../models/SalesVoucher.js';
import { invalid, salesEntry, salesItems, salesDispatch } from '../services/salesSources.js';
import { closeSalesPeriod, linkSalesDispatch, postSales, previewSales, salesDetail } from '../services/salesVoucherService.js';
import { salesReport } from '../services/salesReports.js';
import { governmentStatus, submitGovernment } from '../services/salesGovernment.js';

const router = express.Router();
const reply = (operation, statusCode = 200) => async (req, res) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    return sendSuccess(res, { data: await operation(req), statusCode });
  } catch (error) { return handleError(res, error, req); }
};

export function readSales(req, res, next) {
  const { companyId, isOwner, permissions } = req.user;
  const allowed = new Set(permissions);
  if (companyId && (isOwner || ['read','post','reverse','gst','close'].some(action => permissionImplies(allowed, 'sales:' + action)))) {
    return next();
  }
  return res.status(403).json({ success: false, message: 'Sales accounting access is required.' });
}
const reverse = roleAuth('sales:reverse');
const post = roleAuth('sales:post');
export const authorizeVoucher = (req, res, next) =>
  (req.body?.kind === 'REVERSAL' ? reverse : post)(req, res, next);

router.use(auth, readSales);
router.get('/entry', roleAuth('sales:post'), reply(req => salesEntry(req.user, req.query.search)));
router.get('/items', roleAuth('sales:post'), reply(req => salesItems(req.user, req.query.search)));
router.get('/dispatches/:id', roleAuth('sales:post'), reply(req => salesDispatch(req.user, req.params.id)));
router.get('/reports', reply(async req => {
  const [report, book] = await Promise.all([
    salesReport(req.user, req.query), SalesBook.findById(req.user.companyId).select('closedThrough revision').lean(),
  ]);
  return { ...report, closedThrough: book?.closedThrough || null, revision: book?.revision || 0 };
}));
router.post('/close', roleAuth('sales:close'), reply(req => {
  if (req.body?.confirm !== true) throw invalid('Confirm closing the sales period.');
  return closeSalesPeriod(req.user, req.body.date);
}));
router.post('/preview', authorizeVoucher, reply(req => previewSales(req.user, req.body || {})));
router.post('/', authorizeVoucher, reply(req => postSales(req.user, req.body || {}), 201));
router.post('/:id/dispatch', roleAuth('sales:post'), reply(req => linkSalesDispatch(req.user, req.params.id, req.body?.dispatchId)));
router.post('/:id/government', roleAuth('sales:gst'), reply(req => submitGovernment(req.user, req.params.id, req.body || {})));
router.get('/:id', reply(async req => {
  const voucher = await salesDetail(req.user, req.params.id);
  return { ...voucher, government: await governmentStatus(voucher) };
}));
export default router;
