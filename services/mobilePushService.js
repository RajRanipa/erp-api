import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { google } from 'googleapis';
import Membership from '../models/Membership.js';
import RefreshToken from '../models/RefreshToken.js';
import { AppError } from '../utils/errorHandler.js';
import sendMail from '../utils/sendMail.js';
import { permissionImplies, resolveAccessContext } from './accessControlService.js';
import { mayReviewOrder, orderWork, workKind } from './mobileOrderWorkService.js';
import { boardAlertSources, canReceiveOperationsAlerts } from './operationsAlertPermissions.js';
import { canReadProductionReport } from './productionReportRecipients.js';
import OperationsAlert from '../models/OperationsAlert.js';

const { Schema } = mongoose;
const objectId = Schema.Types.ObjectId;
const deviceSchema = new Schema({
  _id: String, // FCM installation token, never returned to clients or logged.
  loginId: { type: objectId, required: true, unique: true },
  userId: { type: objectId, required: true },
  companyId: { type: objectId, required: true },
  sales: Boolean,
  dispatch: Boolean,
  operations: Boolean,
  orderCard: Boolean,
  productionReports: Boolean,
  mobileEnabled: Boolean,
  platform: { type: String, enum: ['android', 'ios'] },
}, { timestamps: true });
deviceSchema.index({ companyId: 1, sales: 1 });
deviceSchema.index({ companyId: 1, operations: 1 });
deviceSchema.index({ companyId: 1, userId: 1, dispatch: 1 });
deviceSchema.index({ companyId: 1, productionReports: 1, userId: 1 });
deviceSchema.index({ companyId: 1, mobileEnabled: 1, userId: 1 });
const MobilePushDevice = mongoose.model('MobilePushDevice', deviceSchema);

const eventSchema = new Schema({
  _id: String,
  companyId: { type: objectId, required: true },
  orderId: { type: objectId, required: true },
  assignee: objectId,
  kind: { type: String, enum: ['sales', 'dispatch', 'sales-submitted'], required: true },
  channel: { type: String, enum: ['email', 'push'] },
  emailedUsers: [objectId],
  nextAttemptAt: Date,
  expiresAt: { type: Date, required: true },
  attempts: { type: Number, default: 0 },
}, { timestamps: true });
eventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
eventSchema.index({ nextAttemptAt: 1 });
const MobilePushEvent = mongoose.model('MobilePushEvent', eventSchema);

const alerts = {
  'sales-submitted': {
    title: 'Your sales order was submitted',
    body: 'Open Orient Factory to view your sales order.',
    icon: 'ic_erp_sales_notification',
  },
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
const allowed = (actor, kind) => kind === 'sales-submitted'
  ? actor?.isOwner || permissionImplies(actor?.permissions, 'salesorders:submit')
  : mayReviewOrder(actor, kind);

export async function mobilePushSettings(actor, refresh, input, { unified = false } = {}) {
  const { companyId, userId } = actor;
  const login = companyId && typeof refresh === 'string' && await RefreshToken.findOne({
    token: RefreshToken.hashToken(refresh), companyId, userId, membershipId: actor.membershipId,
    tokenVersion: actor.tokenVersion, expiresAt: { $gt: new Date() },
  }).select('_id').lean();
  if (!login) throw new AppError('Sign in again to manage this phone’s alerts.', { statusCode: 401 });
  const scope = { loginId: login._id, companyId, userId };
  if (input === undefined) {
    const existing = await MobilePushDevice.findOne(scope).select('sales dispatch operations orderCard productionReports mobileEnabled').lean();
    const enabled = kind => existing?.mobileEnabled === true || existing?.[kind] === true;
    return { configured: mobilePushConfigured(),
      sales: allowed(actor, 'sales') && enabled('sales'),
      dispatch: allowed(actor, 'dispatch') && enabled('dispatch'),
      operations: canReceiveOperationsAlerts(actor) && enabled('operations'),
      productionReports: canReadProductionReport(actor) && enabled('productionReports'),
      ...(unified ? { mobileEnabled: existing?.mobileEnabled === true } : {}),
      orderCard: existing?.orderCard === true };
  }
  if (input == null) {
    await MobilePushDevice.deleteOne(scope);
    return { sales: false, dispatch: false, operations: false, productionReports: false };
  }
  if (!mobilePushConfigured()) throw new AppError('Push delivery is not configured on the ERP server.', { statusCode: 503 });
  const { token, sales, dispatch, operations, orderCard = false, productionReports, platform, mobileEnabled } = input;
  if (mobileEnabled !== undefined && mobileEnabled !== true) {
    throw new AppError('Invalid notification settings. Use device removal to turn off mobile alerts.', { statusCode: 400 });
  }
  const globalOptIn = mobileEnabled === true;
  if (typeof token !== 'string' || !/^[a-zA-Z0-9:_-]{20,4096}$/.test(token)
      || (!globalOptIn && (typeof sales !== 'boolean' || typeof dispatch !== 'boolean'))
      || (operations !== undefined && typeof operations !== 'boolean')
      || (productionReports !== undefined && typeof productionReports !== 'boolean')
      || (platform !== undefined && !['android', 'ios'].includes(platform))
      || typeof orderCard !== 'boolean') {
    throw new AppError('Invalid notification settings.', { statusCode: 400 });
  }
  if (!globalOptIn && ((sales && !allowed(actor, 'sales')) || (dispatch && !allowed(actor, 'dispatch'))
    || (operations && !canReceiveOperationsAlerts(actor))
    || (productionReports && !canReadProductionReport(actor)))) {
    throw new AppError('Your role cannot receive these alerts.', { statusCode: 403 });
  }
  // Rotation keeps the same refresh document ID; an installation can point at only one login.
  const existing = operations === undefined || productionReports === undefined || platform === undefined
    ? await MobilePushDevice.findOne(scope).select('operations productionReports platform').lean() : null;
  const saleAlerts = allowed(actor, 'sales') && (globalOptIn || sales === true);
  const dispatchAlerts = allowed(actor, 'dispatch') && (globalOptIn || dispatch === true);
  const operationalAlerts = canReceiveOperationsAlerts(actor) && (globalOptIn || (operations ?? existing?.operations === true));
  const reportAlerts = canReadProductionReport(actor) && (globalOptIn || (productionReports ?? existing?.productionReports === true));
  if (!globalOptIn && !saleAlerts && !dispatchAlerts && !operationalAlerts && !reportAlerts) {
    await MobilePushDevice.deleteOne(scope);
  } else {
    await MobilePushDevice.deleteMany({ ...scope, _id: { $ne: token } });
    await MobilePushDevice.updateOne({ _id: token }, {
      $set: { ...scope, sales: saleAlerts, dispatch: dispatchAlerts, operations: operationalAlerts, orderCard,
        mobileEnabled: globalOptIn, productionReports: reportAlerts, platform: platform ?? existing?.platform ?? 'android' },
    }, { upsert: true });
  }
  return { sales: saleAlerts, dispatch: dispatchAlerts, operations: operationalAlerts, productionReports: reportAlerts,
    ...(globalOptIn ? { mobileEnabled: true } : {}) };
}

const lifetimeMs = 24 * 60 * 60 * 1000;
const emailOrderAlertsEnabled = () => process.env.ERP_OPERATION_NOTIFICATIONS_ENABLED === 'true';

export async function queueMobileAlert(kind, order, session) {
  const channels = [...(mobilePushConfigured() ? ['push'] : []), ...(emailOrderAlertsEnabled() ? ['email'] : [])];
  if (!channels.length) return;
  const { _id: orderId, companyId, assignedTo, createdBy } = order;
  const audiences = [[kind, assignedTo]];
  if (kind === 'sales' && createdBy) audiences.push(['sales-submitted', createdBy]);
  const now = new Date();
  await MobilePushEvent.bulkWrite(audiences.flatMap(([kind, assignee]) => channels.map(channel => ({
    updateOne: {
      // Retain legacy push deduplication keys during rollout.
      filter: { _id: `${kind}:${orderId}${channel === 'email' ? ':email' : ''}` },
      update: { $setOnInsert: { companyId, orderId, assignee, kind, channel, nextAttemptAt: now,
        expiresAt: new Date(+now + lifetimeMs) } },
      upsert: true,
    },
  }))), { session });
}

const auth = new google.auth.GoogleAuth({ scopes: ['https://www.googleapis.com/auth/firebase.messaging'] });
const canReceive = (context, session, kind, source) => context?.user?.status === 'active' &&
  context.user.isVerified && context.membership?.status === 'active' &&
  context.role?.status === 'active' && String(context.membership._id) === String(session.membershipId) &&
  Number(context.user.tokenVersion || 0) === session.tokenVersion && (kind === 'operations'
    ? canReceiveOperationsAlerts(context, source) : kind === 'productionReports'
      ? canReadProductionReport(context) : allowed(context, kind));

async function sendFcm(message) {
  await (await auth.getClient()).request({
    url: `https://fcm.googleapis.com/v1/projects/${project()}/messages:send`,
    method: 'POST', timeout: 8000,
    data: { message },
  });
}

function appleAlert(ttl, thread, title, body) {
  return {
    headers: { 'apns-push-type': 'alert', 'apns-priority': '10',
      'apns-expiration': String(Math.floor(Date.now() / 1000) + ttl) },
    payload: { aps: { alert: { title, body }, sound: 'default', 'thread-id': thread } },
  };
}

export function productionReportPushPayload(event, device, ttl) {
  const data = { kind: 'production-report', companyId: String(event.companyId),
    reportShift: event.reportShift, reportDate: event.reportDate, tag: String(event._id) };
  const title = 'Production report ready';
  const body = 'Open Orient Factory to view the shift report.';
  if (device.platform === 'ios') return {
    token: device._id, data, notification: { title, body },
    apns: appleAlert(ttl, 'production-reports', title, body),
  };
  return { token: device._id, android: { priority: 'HIGH', ttl: `${ttl}s` },
    data: { ...data, format: 'erp-order-card-v1', title, body } };
}

async function sendToDevices({ kind, companyId, userId, recipientIds, createdAt, tag, ttl, test = false, source,
  notification, event }, send = sendFcm) {
  const devices = await MobilePushDevice.find({
    companyId, ...(kind === 'sales-submitted' ? { mobileEnabled: true }
      : { $or: [{ mobileEnabled: true }, { [kind]: true }] }),
    ...(createdAt ? { createdAt: { $lte: createdAt } } : {}),
    ...(recipientIds ? { userId: { $in: recipientIds } } : userId ? { userId } : {}),
  }).lean();
  if (!devices.length) return { sent: 0, retry: false };
  const logins = await RefreshToken.find({
    _id: { $in: devices.map(device => device.loginId) }, companyId, expiresAt: { $gt: new Date() },
  }).select('userId membershipId tokenVersion').lean();
  const active = new Map(logins.map(login => [String(login._id), login]));
  const contexts = new Map();
  const delivered = new Set(event?.pushedDevices || []);
  let retry = false;
  let sent = 0;
  const alert = notification || alerts[kind] || {};
  const title = test ? alert.testTitle : alert.title;
  const body = test ? (kind === 'operations'
    ? 'Notification test only. No inventory or production records were changed.'
    : 'Notification test only. No order was created.') : alert.body;
  const android = { priority: 'HIGH', ttl: `${ttl}s` };
  const boardStage = boardAlertSources.includes(source)
    ? (source === 'board_drawing_planned' ? 'drawing' : source.slice('board_'.length))
    : null;
  const boardData = boardStage ? { kind: 'board-work', boardStage, companyId: String(companyId) } : null;
  for (const device of devices) {
    const login = active.get(String(device.loginId));
    if (!login || String(login.userId) !== String(device.userId)) {
      await MobilePushDevice.deleteOne({ _id: device._id, loginId: device.loginId });
      continue;
    }
    const userId = String(device.userId);
    if (!contexts.has(userId)) contexts.set(userId, await resolveAccessContext({ companyId, userId }));
    if (!canReceive(contexts.get(userId), login, kind, source)) continue;
    const fingerprint = event && createHash('sha256').update(device._id).digest('hex');
    if (fingerprint && delivered.has(fingerprint)) continue;
    try {
      const message = kind === 'productionReports' && event ? productionReportPushPayload(event, device, ttl) : device.orderCard === true ? {
        token: device._id, android, data: { format: 'erp-order-card-v1', kind, title, body, tag, ...boardData },
      } : {
        token: device._id, notification: { title, body },
        ...(boardData ? { data: boardData } : {}),
        android: { ...android, notification: {
          channel_id: 'erp_order_alerts', tag, icon: alert.icon || 'ic_erp_notification', visibility: 'PRIVATE',
        } },
      };
      // FCM applies this override only on Apple devices, including registrations
      // that predate the platform field. Android draws its card from message.data.
      if (kind === 'operations') message.apns = appleAlert(ttl, boardStage ? 'erp-board-work' : 'erp-operations', title, body);
      await send(message);
      if (fingerprint) await OperationsAlert.updateOne({ _id: event._id, attempts: event.attempts }, {
        $addToSet: { pushedDevices: fingerprint },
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

export const sendOperationsPush = (event, send) => event.source === 'production'
  ? (event.recipientIds?.length && event.reportShift && event.reportDate ? sendToDevices({
    kind: 'productionReports', source: 'production', companyId: event.companyId,
    recipientIds: event.recipientIds, tag: String(event._id), ttl: 3600, event,
  }, send) : Promise.resolve({ sent: 0, retry: false })) : sendToDevices({
  kind: 'operations', source: event.source, companyId: event.companyId,
  tag: String(event._id), ttl: 3600, event: ['gateway', 'bom', 'packing', ...boardAlertSources].includes(event.source) ? event : undefined,
  notification: { title: event.title, body: ['backend', 'bom', 'packing', 'blanket_quality', ...boardAlertSources].includes(event.source) ? event.body : event.source === 'gateway'
    ? 'Open Gateway Recovery to see the records that need attention.'
    : 'Sign in to the ERP or check your email for details.' },
}, send);

export async function sendMobileTestAlert(actor, kind, send = sendFcm) {
  const operations = kind === 'operations';
  if (!operations && !workKind(kind)) throw new AppError('Choose a sales, dispatch or operations test.', { statusCode: 400 });
  if (!actor.companyId || (operations ? !canReceiveOperationsAlerts(actor)
    : (!allowed(actor, 'sales') || !allowed(actor, kind)))) {
    throw new AppError('You do not have access to send this test notification.', { statusCode: 403 });
  }
  if (!mobilePushConfigured()) throw new AppError('Push delivery is not configured on the ERP server.', { statusCode: 503 });
  const { sent, retry } = await sendToDevices({
    kind, companyId: actor.companyId, userId: actor.userId,
    tag: `test:${kind}`, ttl: 300, test: true,
    ...(operations ? { notification: { testTitle: 'Test · ERP operations' } } : {}),
  }, send);
  if (!sent && retry) throw new AppError('Firebase did not accept the test notification. Check the server push configuration.', { statusCode: 502 });
  if (!sent) throw new AppError('Sign in on your phone with this same account and enable this notification type first.', { statusCode: 409 });
  return { sent, partial: retry };
}

async function deliverOrderEmail(event, send) {
  const { companyId, assignee, kind } = event;
  const memberships = await Membership.find({ companyId, status: 'active', ...(assignee ? { userId: assignee } : {}) })
    .select('roleId userId')
    .populate({ path: 'roleId', match: { companyId, status: 'active' }, select: 'permissions isOwner' })
    .populate({ path: 'userId', match: { status: 'active', isVerified: true,
      'preferences.notifications.emailUpdates': { $ne: false },
    }, select: 'email' }).lean();
  const emailed = new Set((event.emailedUsers || []).map(String));
  const { title, body } = alerts[kind];
  let retry = false;
  for (const { userId: user, roleId: role } of memberships) {
    if (!user?.email || !role || emailed.has(String(user._id))
      || !allowed({ isOwner: role.isOwner, permissions: role.permissions }, kind)) continue;
    try {
      await send({ to: user.email, subject: title, html: `<p>${body}</p>` });
    } catch {
      retry = true;
      continue;
    }
    await MobilePushEvent.updateOne({ _id: event._id, attempts: event.attempts }, { $addToSet: { emailedUsers: user._id } });
  }
  if (retry) throw new Error('Order email delivery will be retried.');
}

export async function deliverOrderNotification(event, { sendEmail = sendMail, sendPush = sendFcm } = {}) {
  const { kind, companyId, assignee, orderId } = event;
  if ((kind === 'dispatch' || kind === 'sales-submitted') && !assignee) return;
  const { model, pending } = kind === 'sales-submitted' ? {
    model: orderWork.sales.model,
    pending: userId => ({ createdBy: userId, cancelledAt: null }),
  } : orderWork[kind];
  if (!await model.exists({ _id: orderId, companyId, ...pending(assignee) })) return;
  const ttl = Math.floor((event.expiresAt.getTime() - Date.now()) / 1000);
  if (ttl < 1) return;
  if (event.channel === 'email') return deliverOrderEmail(event, sendEmail);
  const { retry } = await sendToDevices({
    kind, companyId, userId: assignee, createdAt: event.createdAt, tag: event._id, ttl,
  }, sendPush);
  if (retry) throw new Error('FCM delivery will be retried');
}

export function startMobilePushWorker() {
  const channels = [...(mobilePushConfigured() ? ['push', null] : []), ...(emailOrderAlertsEnabled() ? ['email'] : [])];
  if (!channels.length) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (let i = 0; i < 10; i++) {
        const now = Date.now();
        const event = await MobilePushEvent.findOneAndUpdate({
          channel: { $in: channels }, expiresAt: { $gt: new Date(now) }, nextAttemptAt: { $lte: new Date(now) },
        }, { $set: { nextAttemptAt: new Date(now + 20 * 60_000) }, $inc: { attempts: 1 } },
        { new: true, sort: { nextAttemptAt: 1 } });
        if (!event) break;
        const lease = { _id: event._id, attempts: event.attempts };
        try {
          await deliverOrderNotification(event);
          await MobilePushEvent.deleteOne(lease);
        } catch {
          await MobilePushEvent.updateOne(lease, { $set: {
            nextAttemptAt: new Date(Date.now() + Math.min(2 ** event.attempts, 60) * 30_000),
          } });
          console.warn('[order-notifications] Delivery will be retried. Check notification provider configuration and connectivity.');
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
