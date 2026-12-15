import {
  addCampaignOperation, getCampaignOperationItems, getCampaignOperations,
  includeCampaignOperation, saveCampaignPlan, voidCampaignOperation,
} from '../services/campaignOperationsService.js';
import { sendSuccess } from '../utils/apiResponse.js';

const companyId = req => req.user?.companyId || req.user?.company?._id || req.user?.company;

export async function getOperations(req, res) {
  const data = await getCampaignOperations(companyId(req), req.params.id, { view: req.query.view });
  return sendSuccess(res, { data });
}

export async function listOperationItems(req, res) {
  const data = await getCampaignOperationItems(companyId(req), req.params.id, req.query);
  return sendSuccess(res, { data });
}

export async function putPlan(req, res) {
  const data = await saveCampaignPlan(companyId(req), req.params.id, req.user.userId, req.body || {});
  return sendSuccess(res, { data, message: 'Production plan saved' });
}

export async function postOperationEntry(req, res) {
  const data = await addCampaignOperation(
    companyId(req), req.params.id, req.user.userId, req.get('Idempotency-Key'), req.body || {},
    { view: req.query.view },
  );
  return sendSuccess(res, { data, message: 'Production entry recorded' });
}

export async function voidOperationEntry(req, res) {
  const data = await voidCampaignOperation(
    companyId(req), req.params.id, req.params.entryId, req.user.userId, req.body || {},
  );
  return sendSuccess(res, { data, message: 'Production entry voided' });
}

export async function includeOperationEntry(req, res) {
  const data = await includeCampaignOperation(
    companyId(req), req.params.id, req.params.entryId, req.user.userId, req.body || {},
  );
  return sendSuccess(res, { data, message: 'Distinct output included' });
}
