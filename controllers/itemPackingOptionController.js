import { listPackingMaterials, listPackingOptions, savePackingOption } from '../services/itemPackingOptionService.js';
import { actorIdFromRequest, companyIdFromRequest } from '../utils/companyRequestContext.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { handleError } from '../utils/errorHandler.js';

export async function getItemPackingOptions(req, res) {
  try {
    return sendSuccess(res, { data: await listPackingOptions(companyIdFromRequest(req), req.params.id) });
  } catch (error) {
    return handleError(res, error, req);
  }
}

export async function getItemPackingMaterials(req, res) {
  try {
    const page = await listPackingMaterials(companyIdFromRequest(req), req.params.id, req.query);
    return sendSuccess(res, { data: page.data, meta: page.meta });
  } catch (error) {
    return handleError(res, error, req);
  }
}

export async function putItemPackingOption(req, res) {
  try {
    const option = await savePackingOption(companyIdFromRequest(req), actorIdFromRequest(req), req.params.id, req.body);
    return sendSuccess(res, { data: { option }, message: 'Packing option saved' });
  } catch (error) {
    return handleError(res, error, req);
  }
}
