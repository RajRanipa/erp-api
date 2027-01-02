import mongoose from 'mongoose';
import DispatchOrder from '../models/DispatchOrder.js';
import SalesOrder from '../models/SalesOrder.js';
import { awaitingDispatchFilter } from './salesDispatchProgress.js';
import { AppError } from '../utils/errorHandler.js';
import { permissionImplies } from './accessControlService.js';

const { Schema, Types } = mongoose;
const view = new Schema({
  companyId: { type: Schema.Types.ObjectId, required: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  orderId: { type: Schema.Types.ObjectId, required: true },
  kind: { type: String, enum: ['sales', 'dispatch'], required: true },
}, { timestamps: true });
view.index({ orderId: 1, companyId: 1, userId: 1, kind: 1 }, { unique: true });
const MobileOrderView = mongoose.model('MobileOrderView', view);

export const orderWork = Object.freeze({
  sales: {
    permission: 'salesorders:manage',
    model: SalesOrder,
    pending: () => awaitingDispatchFilter,
  },
  dispatch: {
    permission: 'dispatch:execute',
    model: DispatchOrder,
    pending: userId => ({ status: 'ASSIGNED', assignedTo: userId }),
  },
});

export const workKind = kind => typeof kind === 'string' && Object.hasOwn(orderWork, kind);
export const mayReviewOrder = (actor, kind) => workKind(kind) &&
  (actor.isOwner || permissionImplies(new Set(actor.permissions), orderWork[kind].permission));

async function counts(actor, kind) {
  if (!mayReviewOrder(actor, kind)) return null;
  const { model, pending } = orderWork[kind];
  const companyId = new Types.ObjectId(actor.companyId);
  const userId = new Types.ObjectId(actor.userId);
  const [result] = await model.aggregate([
    { $match: { companyId, ...pending(userId) } },
    { $project: { _id: 1 } },
    { $lookup: {
      from: MobileOrderView.collection.name,
      localField: '_id', foreignField: 'orderId',
      pipeline: [{ $match: { companyId, userId, kind } }, { $limit: 1 }, { $project: { _id: 1 } }],
      as: 'view',
    } },
    { $group: { _id: null, total: { $sum: 1 }, reviewed: { $sum: { $size: '$view' } } } },
  ]);
  const { total = 0, reviewed = 0 } = result || {};
  return { unseen: total - reviewed, reviewed };
}

export async function getMobileOrderWork(actor) {
  const [sales, dispatch] = await Promise.all(['sales', 'dispatch'].map(kind => counts(actor, kind)));
  return { sales, dispatch };
}

export async function markMobileOrderViewed(actor, kind, orderId) {
  if (!workKind(kind) || !/^[a-f\d]{24}$/i.test(orderId || '')) {
    throw new AppError('Invalid order.', { statusCode: 400 });
  }
  if (!mayReviewOrder(actor, kind)) {
    throw new AppError('You do not have access to this order type.', { statusCode: 403 });
  }
  const { companyId, userId } = actor;
  const { model, pending } = orderWork[kind];
  const order = await model.exists({ _id: orderId, companyId, ...pending(userId) });
  if (!order) return { recorded: false };
  const key = { companyId, userId, orderId, kind };
  try {
    await MobileOrderView.updateOne(key, { $setOnInsert: key }, { upsert: true });
  } catch (error) {
    if (error?.code !== 11000) throw error;
  }
  return { recorded: true };
}
