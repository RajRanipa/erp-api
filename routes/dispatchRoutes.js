import express from 'express';
import auth, { roleAuth } from '../middleware/authMiddleware.js';
import {
  cancelDispatch, captureScan, completeDispatch, createDispatch, dispatchAssignees,
  getDispatch, listDispatch, removeDispatchScan,
} from '../services/dispatchService.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError, handleError } from '../utils/errorHandler.js';

const router = express.Router();
const office = roleAuth('dispatch:manage');
const dispatcher = roleAuth('dispatch:execute');
const reply = (operation, statusCode = 200) => async (req, res) => {
  try {
    if (!req.user.companyId) throw new AppError('Company context required', { statusCode: 403 });
    return sendSuccess(res, { data: await operation(req), statusCode });
  } catch (error) {
    return handleError(res, error, req);
  }
};

router.use(auth);
router.get('/mine', dispatcher, reply(req => listDispatch(req.user, false, req.query.status)));
router.get('/mine/:id', dispatcher, reply(req => getDispatch(req.user, req.params.id, false)));
router.post('/mine/:id/scans', dispatcher, reply(async req => {
  const order = await captureScan(req.user, req.params.id, req.body?.code);
  if (req.query.summary !== '1') return order;
  return { scanned: order.scans.length, required: order.lines.reduce((sum, line) => sum + line.quantity, 0) };
}));
router.delete('/mine/:id/scans/:serial', dispatcher, reply(req => removeDispatchScan(req.user, req.params.id, req.params.serial)));
router.post('/mine/:id/complete', dispatcher, reply(req => completeDispatch(req.user, req.params.id)));
router.get('/assignees', office, reply(req => dispatchAssignees(req.user.companyId)));
router.get('/orders', office, reply(req => listDispatch(req.user, true, req.query.status)));
router.post('/orders', office, reply(req => createDispatch(req.user, req.body || {}), 201));
router.get('/orders/:id', office, reply(req => getDispatch(req.user, req.params.id, true)));
router.post('/orders/:id/cancel', office, reply(req => cancelDispatch(req.user, req.params.id)));

export default router;
