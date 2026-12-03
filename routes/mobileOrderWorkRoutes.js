import express from 'express';
import auth from '../middleware/authMiddleware.js';
import { getMobileOrderWork, markMobileOrderViewed } from '../services/mobileOrderWorkService.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError, handleError } from '../utils/errorHandler.js';

const router = express.Router();
router.use(auth);
const reply = action => async (req, res) => {
  try {
    if (!req.user.companyId) throw new AppError('Company context required.', { statusCode: 403 });
    return sendSuccess(res, { data: await action(req) });
  } catch (err) {
    return handleError(res, err, req);
  }
};
router.get('/', reply(req => getMobileOrderWork(req.user)));
router.post('/:kind/:id/view', reply(req => markMobileOrderViewed(req.user, req.params.kind, req.params.id)));
export default router;
