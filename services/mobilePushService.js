import mongoose from 'mongoose';
import { google } from 'googleapis';
import RefreshToken from '../models/RefreshToken.js';
import DispatchOrder from '../models/DispatchOrder.js';
import SalesOrder from '../models/SalesOrder.js';
import { AppError } from '../utils/errorHandler.js';
import { permissionImplies, resolveAccessContext } from './accessControlService.js';

const { Schema } = mongoose;
const objectId = Schema.Types.ObjectId;
const deviceSchema = new Schema({
  _id: String, // FCM installation token, never returned to clients or logged.
  loginId: { type: objectId, required: true, unique: true },
  userId: { type: objectId, required: true },
  companyId: { type: objectId, required: true },
  sales: Boolean,
  dispatch: Boolean,
}, { timestamps: true });
deviceSchema.index({ companyId: 1, sales: 1 });
deviceSchema.index({ companyId: 1, userId: 1, dispatch: 1 });
const MobilePushDevice = mongoose.model('MobilePushDevice', deviceSchema);

const eventSchema = new Schema({
  _id: String,
  companyId: { type: objectId, required: true },
  orderId: { type: objectId, required: true },
  assignee: objectId,
  kind: { type: String, enum: ['sales', 'dispatch'], required: true },
  nextAttemptAt: Date,
  expiresAt: { type: Date, required: true },
  attempts: { type: Number, default: 0 },
}, { timestamps: true });
eventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
eventSchema.index({ nextAttemptAt: 1 });
const MobilePushEvent = mongoose.model('MobilePushEvent', eventSchema);

const alerts = {
  sales: {
    permission: 'salesorders:manage',
    title: 'New sales order',
    body: 'A confirmed order is waiting for office review.',
  },
  dispatch: {
    permission: 'dispatch:execute',
    title: 'Dispatch order assigned',
    body: 'You have a truck load to prepare.',
  },
};
const project = () => process.env.ERP_FCM_PROJECT_ID?.trim() || '';
export const mobilePushConfigured = () => /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project());
const allowed = (actor, key) =>
  actor.isOwner || permissionImplies(new Set(actor.permissions), alerts[key].permission);

export async function mobilePushSettings(actor, refresh, input) {
  const { companyId, userId } = actor;
  const login = companyId && typeof refresh === 'string' && await RefreshToken.findOne({
    token: RefreshToken.hashToken(refresh), companyId, userId, membershipId: actor.membershipId,
    tokenVersion: actor.tokenVersion, expiresAt: { $gt: new Date() },
  }).select('_id').lean();
  if (!login) throw new AppError('Sign in again to manage this phone’s alerts.', { statusCode: 401 });
  const scope = { loginId: login._id, companyId, userId };
  if (input === undefined) {
    const existing = await MobilePushDevice.findOne(scope).select('sales dispatch').lean();
    return { configured: mobilePushConfigured(),
      sales: allowed(actor, 'sales') && existing?.sales === true,
      dispatch: allowed(actor, 'dispatch') && existing?.dispatch === true };
  }
  if (input == null || (input.sales === false && input.dispatch === false)) {
    await MobilePushDevice.deleteOne(scope);
    return { sales: false, dispatch: false };
  }
  if (!mobilePushConfigured()) throw new AppError('Push delivery is not configured on the ERP server.', { statusCode: 503 });
  const { token, sales, dispatch } = input;
  if (typeof token !== 'string' || !/^[a-zA-Z0-9:_-]{20,4096}$/.test(token)
      || typeof sales !== 'boolean' || typeof dispatch !== 'boolean') {
    throw new AppError('Invalid notification settings.', { statusCode: 400 });
  }
  if ((sales && !allowed(actor, 'sales')) || (dispatch && !allowed(actor, 'dispatch'))) {
    throw new AppError('Your role cannot receive these alerts.', { statusCode: 403 });
  }
  // Rotation keeps the same refresh document ID; an installation can point at only one login.
  await MobilePushDevice.deleteMany({ ...scope, _id: { $ne: token } });
  await MobilePushDevice.updateOne({ _id: token }, { $set: { ...scope, sales, dispatch } }, { upsert: true });
  return { sales, dispatch };
}

const lifetimeMs = 24 * 60 * 60 * 1000;

export async function queueMobileAlert(kind, order, session) {
  if (!mobilePushConfigured()) return;
  const { _id: orderId, companyId, assignedTo: assignee } = order;
  await MobilePushEvent.updateOne(
    { _id: `${kind}:${orderId}` },
    { $setOnInsert: { companyId, orderId, assignee, kind, nextAttemptAt: new Date(),
      expiresAt: new Date(Date.now() + lifetimeMs) } },
    { upsert: true, session },
  );
}

const auth = new google.auth.GoogleAuth({ scopes: ['https://www.googleapis.com/auth/firebase.messaging'] });
const canReceive = (context, session, kind) => context?.user?.status === 'active' &&
  context.user.isVerified && context.membership?.status === 'active' &&
  context.role?.status === 'active' && String(context.membership._id) === String(session.membershipId) &&
  Number(context.user.tokenVersion || 0) === session.tokenVersion && allowed(context, kind);

async function deliver(event) {
  const { kind, companyId, assignee, orderId } = event;
  const order = { _id: orderId, companyId };
  const pending = kind === 'sales'
    ? await SalesOrder.exists({ ...order, cancelledAt: null, dispatchOrderId: null })
    : await DispatchOrder.exists({ ...order, assignedTo: assignee, status: 'ASSIGNED' });
  if (!pending) return;
  const devices = await MobilePushDevice.find({
    companyId, [kind]: true, createdAt: { $lte: event.createdAt },
    ...(assignee ? { userId: assignee } : {}),
  }).lean();
  if (!devices.length) return;
  const logins = await RefreshToken.find({
    _id: { $in: devices.map(device => device.loginId) }, companyId, expiresAt: { $gt: new Date() },
  }).select('userId membershipId tokenVersion').lean();
  const active = new Map(logins.map(login => [String(login._id), login]));
  const contexts = new Map();
  let retry = false;
  const alert = alerts[kind];
  const ttl = Math.floor((event.expiresAt.getTime() - Date.now()) / 1000);
  if (ttl < 1) return;
  for (const device of devices) {
    const login = active.get(String(device.loginId));
    if (!login || String(login.userId) !== String(device.userId)) {
      await MobilePushDevice.deleteOne({ _id: device._id, loginId: device.loginId });
      continue;
    }
    const userId = String(device.userId);
    if (!contexts.has(userId)) contexts.set(userId, await resolveAccessContext({ companyId, userId }));
    if (!canReceive(contexts.get(userId), login, kind)) continue;
    try {
      await (await auth.getClient()).request({
        url: `https://fcm.googleapis.com/v1/projects/${project()}/messages:send`,
        method: 'POST', timeout: 8000,
        data: { message: {
          token: device._id,
          notification: { title: alert.title, body: alert.body },
          android: { priority: 'HIGH', ttl: `${ttl}s`,
            notification: { channel_id: 'erp_order_alerts', tag: event._id, visibility: 'PRIVATE' } },
        } },
      });
    } catch (error) {
      const details = error.response?.data?.error?.details || [];
      if (details.some(detail => detail.errorCode === 'UNREGISTERED')) {
        await MobilePushDevice.deleteOne({ _id: device._id, loginId: device.loginId });
      } else {
        retry = true;
      }
    }
  }
  if (retry) throw new Error('FCM delivery will be retried');
}

export function startMobilePushWorker() {
  if (!mobilePushConfigured()) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (let i = 0; i < 10; i++) {
        const now = Date.now();
        const event = await MobilePushEvent.findOneAndUpdate({
          expiresAt: { $gt: new Date(now) }, nextAttemptAt: { $lte: new Date(now) },
        }, { $set: { nextAttemptAt: new Date(now + 20 * 60_000) }, $inc: { attempts: 1 } },
        { new: true, sort: { nextAttemptAt: 1 } });
        if (!event) break;
        const lease = { _id: event._id, attempts: event.attempts };
        try {
          await deliver(event);
          await MobilePushEvent.deleteOne(lease);
        } catch {
          await MobilePushEvent.updateOne(lease, { $set: {
            nextAttemptAt: new Date(Date.now() + Math.min(2 ** event.attempts, 60) * 30_000),
          } });
          console.warn('[mobile-push] Delivery will be retried. Check Firebase configuration and connectivity.');
        }
      }
    } catch {
      console.warn('[mobile-push] Could not process the notification queue.');
    } finally {
      running = false;
    }
  };
  void tick();
  setInterval(tick, 5_000).unref();
}
