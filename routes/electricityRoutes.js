import express from 'express';
import auth, { roleAuth } from '../middleware/authMiddleware.js';
import { listElectricityReadings, recordElectricityReading } from '../services/electricityReadingService.js';
import { sendSuccess } from '../utils/apiResponse.js';

const router = express.Router();
router.use(auth);

router.get('/readings', roleAuth('electricity:read'), async (req, res) => {
  const data = await listElectricityReadings(req.user.companyId, req.query);
  return sendSuccess(res, { data });
});

router.post('/readings', roleAuth('electricity:read', 'electricity:create'), async (req, res) => {
  const { reading, created } = await recordElectricityReading(req.user.companyId, req.user.userId, req.body);
  return sendSuccess(res, { data: reading, statusCode: created ? 201 : 200 });
});

export default router;
