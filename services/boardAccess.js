import mongoose from 'mongoose';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import ProductionOrder from '../models/ProductionOrder.js';
import { AppError } from '../utils/errorHandler.js';
import { permissionImplies } from './accessControlService.js';

export const boardStages = Object.freeze({ draw: 'drawing', dry: 'drying', edge: 'edging', pack: 'packing' });
export const boardStageProcesses = Object.freeze({
  draw: [], dry: ['DRAWN', 'DRYING'], edge: ['DRIED_AWAITING_QC'], pack: ['EDGED'],
});
export const hasPermission = (user, key) => user?.isOwner === true || permissionImplies(user?.permissions, key);
export const requirePermission = (user, key) => {
  if (!hasPermission(user, key)) throw new AppError('You do not have permission to perform this action.',
    { statusCode: 403, code: 'INSUFFICIENT_PERMISSION', details: { required: [key] } });
};

export async function productionOrderIsBoard(companyId, id, session = null) {
  if (!mongoose.isObjectIdOrHexString(id)) throw new AppError('Invalid production order ID.', { statusCode: 400 });
  const order = await ProductionOrder.findOne({ companyId, _id: id }).select('outputItemId').session(session).lean();
  if (!order) throw new AppError('Production order was not found.', { statusCode: 404, code: 'PRODUCTION_ORDER_NOT_FOUND' });
  const board = await ItemFamily.findOne({ companyId, code: 'BOARD' }).select('_id').session(session).lean();
  return Boolean(board && await ItemMaster.exists({ companyId, _id: order.outputItemId, familyId: board._id }).session(session));
}
