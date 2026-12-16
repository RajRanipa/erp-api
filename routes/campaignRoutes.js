

import express from 'express';
import {
  createCampaign,
  listCampaigns,
  getCampaignById,
  updateCampaign,
  updateCampaignStatus,
  deleteCampaign,
  validateCampaign,
  activeCampaigns,
  campaignOverview,
  campaignHighlight,
  campaignProductionReport,
  campaignProductionRecords,
} from '../controllers/campaignController.js';
import {
  getOperations, listOperationItems, putPlan, postOperationEntry, voidOperationEntry, includeOperationEntry,
} from '../controllers/campaignOperationsController.js';
import auth, { roleAuth } from '../middleware/authMiddleware.js';

const router = express.Router();
router.use(auth);
// GET /api/campaigns
router.get('/active', roleAuth('campaigns:read'), activeCampaigns);

router.get('/overview', roleAuth('campaigns:read'), campaignOverview);
router.get('/highlight', roleAuth('campaigns:read'), campaignHighlight);

router.get('/', roleAuth('campaigns:read'), listCampaigns);

router.get(
  '/:id/production-report',
  roleAuth('campaigns:read', 'production:read'),
  campaignProductionReport,
);

router.get(
  '/:id/production-records',
  roleAuth('campaigns:read', 'production:read'),
  campaignProductionRecords,
);

const readOperations = ['campaigns:read', 'production:read'];
router.get('/:id/operations', roleAuth(...readOperations), getOperations);
router.get('/:id/operations/items', roleAuth(...readOperations), listOperationItems);
router.put('/:id/operations/plan', roleAuth(...readOperations, 'campaigns:update'), putPlan);
router.post('/:id/operations/entries', roleAuth(...readOperations, 'production:create'), postOperationEntry);
router.patch(
  '/:id/operations/entries/:entryId/void',
  roleAuth(...readOperations, 'campaigns:update'),
  voidOperationEntry,
);
router.patch(
  '/:id/operations/entries/:entryId/include',
  roleAuth(...readOperations, 'campaigns:update'),
  includeOperationEntry,
);

// GET /api/campaigns/:id
router.get('/:id', roleAuth('campaigns:read'), getCampaignById);

// POST /api/campaigns
router.post('/', roleAuth('campaigns:create'), validateCampaign, createCampaign);

router.put('/:id/status', roleAuth('campaigns:update'), updateCampaignStatus);

// PUT /api/campaigns/:id
router.put('/:id', roleAuth('campaigns:update'), validateCampaign, updateCampaign);

// DELETE /api/campaigns/:id
router.delete('/:id', roleAuth('campaigns:delete'), deleteCampaign);

export default router;
