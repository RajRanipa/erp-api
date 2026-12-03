import express from 'express';
import auth from '../middleware/authMiddleware.js';
import { mobilePushSettings } from '../services/mobilePushService.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { handleError } from '../utils/errorHandler.js';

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

export default router;
