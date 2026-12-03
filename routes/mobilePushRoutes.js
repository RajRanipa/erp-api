import express from 'express';
import auth, { roleAuth } from '../middleware/authMiddleware.js';
import { rateLimit } from '../middleware/rateLimitMiddleware.js';
import { mobilePushSettings, sendMobileTestAlert } from '../services/mobilePushService.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError, handleError } from '../utils/errorHandler.js';

const router = express.Router();
router.use(auth);
const reply = input => async (req, res) => {
  try {
    const data = await mobilePushSettings(req.user, req.cookies?.refreshToken, input(req));
    return sendSuccess(res, { data });
  } catch (error) {
    return handleError(res, error, req);
  }
};
router.get('/', reply(() => undefined));
router.post('/', reply(req => req.body || {}));
router.delete('/', reply(() => null));
router.post('/test', roleAuth('salesorders:manage'), rateLimit({
  max: 6, windowMs: 60_000, key: req => `${req.user.companyId}:${req.user.userId}`,
}), async (req, res) => {
  try {
    if (!req.is('application/json')) throw new AppError('Send the test as JSON.', { statusCode: 415 });
    return sendSuccess(res, { data: await sendMobileTestAlert(req.user, req.body?.kind) });
  } catch (error) { return handleError(res, error, req); }
});

export default router;
