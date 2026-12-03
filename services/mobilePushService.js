import mongoose from 'mongoose';
import { google } from 'googleapis';
import RefreshToken from '../models/RefreshToken.js';
import { AppError } from '../utils/errorHandler.js';
import { resolveAccessContext } from './accessControlService.js';
import { mayReviewOrder, orderWork, workKind } from './mobileOrderWorkService.js';

const { Schema } = mongoose;
const objectId = Schema.Types.ObjectId;
const deviceSchema = new Schema({
  _id: String, // FCM installation token, never returned to clients or logged.
  loginId: { type: objectId, required: true, unique: true },
  userId: { type: objectId, required: true },
  companyId: { type: objectId, required: true },
  sales: Boolean,
  dispatch: Boolean,
  orderCard: Boolean,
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
    title: 'New sales order',
    body: 'A confirmed order is waiting for office review.',
    icon: 'ic_erp_sales_notification',
    testTitle: 'Test · Sales order',
  },
  dispatch: {
    title: 'Dispatch order assigned',
    body: 'You have a truck load to prepare.',
    icon: 'ic_erp_dispatch_notification',
    testTitle: 'Test · Dispatch order',
  },
};
const project = () => process.env.ERP_FCM_PROJECT_ID?.trim() || '';
export const mobilePushConfigured = () => /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project());
const allowed = mayReviewOrder;

export async function mobilePushSettings(actor, refresh, input) {
  const { companyId, userId } = actor;
  const login = companyId && typeof refresh === 'string' && await RefreshToken.findOne({
    token: RefreshToken.hashToken(refresh), companyId, userId, membershipId: actor.membershipId,
    tokenVersion: actor.tokenVersion, expiresAt: { $gt: new Date() },
  }).select('_id').lean();
  if (!login) throw new AppError('Sign in again to manage this phone’s alerts.', { statusCode: 401 });
  const scope = { loginId: login._id, companyId, userId };
  if (input === undefined) {
    const existing = await MobilePushDevice.findOne(scope).select('sales dispatch orderCard').lean();
    return { configured: mobilePushConfigured(),
      sales: allowed(actor, 'sales') && existing?.sales === true,
      dispatch: allowed(actor, 'dispatch') && existing?.dispatch === true,
      orderCard: existing?.orderCard === true };
  }
  if (input == null || (input.sales === false && input.dispatch === false)) {
    await MobilePushDevice.deleteOne(scope);
    return { sales: false, dispatch: false };
  }
  if (!mobilePushConfigured()) throw new AppError('Push delivery is not configured on the ERP server.', { statusCode: 503 });
  const { token, sales, dispatch, orderCard = false } = input;
  if (typeof token !== 'string' || !/^[a-zA-Z0-9:_-]{20,4096}$/.test(token)
      || typeof sales !== 'boolean' || typeof dispatch !== 'boolean'
      || typeof orderCard !== 'boolean') {
    throw new AppError('Invalid notification settings.', { statusCode: 400 });
  }
  if ((sales && !allowed(actor, 'sales')) || (dispatch && !allowed(actor, 'dispatch'))) {
    throw new AppError('Your role cannot receive these alerts.', { statusCode: 403 });
  }
  // Rotation keeps the same refresh document ID; an installation can point at only one login.
  await MobilePushDevice.deleteMany({ ...scope, _id: { $ne: token } });
  await MobilePushDevice.updateOne({ _id: token }, { $set: { ...scope, sales, dispatch, orderCard } }, { upsert: true });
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

async function sendFcm(message) {
  await (await auth.getClient()).request({
    url: `https://fcm.googleapis.com/v1/projects/${project()}/messages:send`,
    method: 'POST', timeout: 8000,
    data: { message },
  });
}

async function sendToDevices({ kind, companyId, userId, createdAt, tag, ttl, test = false }, send = sendFcm) {
  const devices = await MobilePushDevice.find({
    companyId, [kind]: true,
    ...(createdAt ? { createdAt: { $lte: createdAt } } : {}),
    ...(userId ? { userId } : {}),
  }).lean();
  if (!devices.length) return { sent: 0, retry: false };
  const logins = await RefreshToken.find({
    _id: { $in: devices.map(device => device.loginId) }, companyId, expiresAt: { $gt: new Date() },
  }).select('userId membershipId tokenVersion').lean();
  const active = new Map(logins.map(login => [String(login._id), login]));
  const contexts = new Map();
  let retry = false;
  let sent = 0;
  const alert = alerts[kind];
  const title = test ? alert.testTitle : alert.title;
  const body = test ? 'Notification test only. No order was created.' : alert.body;
  const android = { priority: 'HIGH', ttl: `${ttl}s` };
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
      // Data-only delivery lets the installed client draw the card in the background.
      // Older builds still receive a standard Firebase notification.
      await send(device.orderCard === true ? {
        token: device._id, android, data: { format: 'erp-order-card-v1', kind, title, body, tag },
      } : {
        token: device._id, notification: { title, body },
        android: { ...android, notification: {
          channel_id: 'erp_order_alerts', tag, icon: alert.icon, visibility: 'PRIVATE',
        } },
      });
      sent++;
    } catch (error) {
      const details = error.response?.data?.error?.details || [];
      if (details.some(detail => detail.errorCode === 'UNREGISTERED')) {
        await MobilePushDevice.deleteOne({ _id: device._id, loginId: device.loginId });
      } else {
        retry = true;
      }
    }
  }
  return { sent, retry };
}

export async function sendMobileTestAlert(actor, kind, send = sendFcm) {
  if (!workKind(kind)) throw new AppError('Choose a sales or dispatch test.', { statusCode: 400 });
  if (!actor.companyId || !allowed(actor, 'sales') || !allowed(actor, kind)) {
    throw new AppError('You do not have access to send this test notification.', { statusCode: 403 });
  }
  if (!mobilePushConfigured()) throw new AppError('Push delivery is not configured on the ERP server.', { statusCode: 503 });
  const { sent, retry } = await sendToDevices({
    kind, companyId: actor.companyId, userId: actor.userId,
    tag: `test:${kind}`, ttl: 300, test: true,
  }, send);
  if (!sent && retry) throw new AppError('Firebase did not accept the test notification. Check the server push configuration.', { statusCode: 502 });
  if (!sent) throw new AppError('Sign in on your phone with this same account and enable this notification type first.', { statusCode: 409 });
  return { sent, partial: retry };
}

async function deliver(event) {
  const { kind, companyId, assignee, orderId } = event;
  const { model, pending } = orderWork[kind];
  if (!await model.exists({ _id: orderId, companyId, ...pending(assignee) })) return;
  const ttl = Math.floor((event.expiresAt.getTime() - Date.now()) / 1000);
  if (ttl < 1) return;
  const { retry } = await sendToDevices({
    kind, companyId, userId: assignee, createdAt: event.createdAt, tag: event._id, ttl,
  });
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
