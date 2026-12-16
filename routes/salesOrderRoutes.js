import express from 'express';
import auth, { roleAuth } from '../middleware/authMiddleware.js';
import { permissionImplies } from '../services/accessControlService.js';
import {
  assignSalesDispatch, cancelSalesOrder, createSalesOrder, findSalesCustomers,
  findSalesItems, getSalesOrder, listSalesOrders,
} from '../services/salesOrderService.js';
import { AppError, handleError } from '../utils/errorHandler.js';
import { sendSuccess } from '../utils/apiResponse.js';

const router = express.Router();
const can = (user, permission) => user.isOwner || permissionImplies(new Set(user.permissions || []), permission);
const office = user => can(user, 'salesorders:manage');
const readOrders = (req, res, next) => {
  if (office(req.user) || can(req.user, 'salesorders:submit')) return next();
  return res.status(403).json({ success: false, message: 'Sales order access is required.' });
};
const reply = (operation, statusCode = 200) => async (req, res) => {
  try {
    if (!req.user.companyId) throw new AppError('Company context required', { statusCode: 403 });
    return sendSuccess(res, { data: await operation(req), statusCode });
  } catch (error) { return handleError(res, error, req); }
};

router.use(auth);
router.get('/customers', roleAuth('salesorders:submit'), reply(req => findSalesCustomers(req.user, req.query.search)));
// Backward compatibility for installed APKs; new clients use Inventory's sales-picker view.
router.get('/items', roleAuth('salesorders:submit'), reply(req =>
  findSalesItems(req.user, req.query.search, { includeUnserialized: false })));
router.get('/', readOrders, reply(req => listSalesOrders(req.user, office(req.user), req.query)));
router.post('/', roleAuth('salesorders:submit'), reply(req => createSalesOrder(req.user, req.body || {}), 201));
router.get('/:id', readOrders, reply(req => getSalesOrder(req.user, req.params.id, office(req.user))));
router.post('/:id/dispatch', roleAuth('salesorders:manage', 'dispatch:manage'), reply(req => assignSalesDispatch(req.user, req.params.id, req.body || {}), 201));
router.post('/:id/cancel', roleAuth('salesorders:manage'), reply(req => cancelSalesOrder(req.user, req.params.id)));
export default router;
