import Membership from '../models/Membership.js';
import ItemMaster from '../models/ItemMaster.js';
import OperationsAlert from '../models/OperationsAlert.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import { FACTORY_TIME_ZONE } from '../utils/factoryDate.js';
import sendMail from '../utils/sendMail.js';
import { mobilePushConfigured, sendOperationsPush } from './mobilePushService.js';
import { canReceiveOperationsAlerts } from './operationsAlertPermissions.js';
import { activeProductionReportRecipientIds, canReadProductionReport } from './productionReportRecipients.js';

const MAX_DELIVERY_ATTEMPTS = 5;
const ALERT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const claimDuration = 5 * 60_000;
const escapeHtml = text => text.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);

export async function queueOperationsAlert({ key, companyId, source, title, body, html,
  recipientIds, reportShift, reportDate, channels = ['email', 'push'] }, { session } = {}) {
  if (source === 'production' && (!recipientIds?.length || !reportShift || !reportDate)) return;
  const now = new Date();
  // Keep one job per delivery channel: a mail failure cannot re-send a successful push.
  await OperationsAlert.bulkWrite(channels.map(channel => ({
    updateOne: {
      filter: { _id: `${companyId}:${key}:${channel}` },
      update: { $setOnInsert: { companyId, source, channel, title, body,
        ...(source === 'production' ? { recipientIds, reportShift, reportDate } : {}),
        ...(html && channel === 'email' ? { html } : {}), nextAttemptAt: now,
        expiresAt: new Date(+now + ALERT_RETENTION_MS) } },
      upsert: true,
    },
  })), session ? { ordered: true, session } : { ordered: false });
}

async function queuePendingGatewayItemAlerts(pendingField, groupFields, buildAlert) {
  const groups = await ProductionBlanketRoll.aggregate([
    { $match: { [pendingField]: true } },
    { $sort: { _id: 1 } },
    { $limit: 100 },
    { $group: { _id: { companyId: '$companyId', itemId: '$itemId', ...groupFields,
      date: { $dateToString: { format: '%Y-%m-%d', date: '$at', timezone: FACTORY_TIME_ZONE } } },
      records: { $push: '$_id' } } },
    { $lookup: { from: ItemMaster.collection.name, localField: '_id.itemId', foreignField: '_id',
      let: { company: '$_id.companyId' }, pipeline: [
        { $match: { $expr: { $eq: ['$companyId', '$$company'] } } }, { $project: { sku: 1 } },
      ], as: 'items' } },
  ]);
  for (const { _id: group, records, items } of groups) {
    await queueOperationsAlert({ companyId: group.companyId, channels: ['push'],
      ...buildAlert(group, items[0]?.sku || 'A production item') });
    await ProductionBlanketRoll.updateMany({ companyId: group.companyId, _id: { $in: records }, [pendingField]: true },
      { $unset: { [pendingField]: '' } });
  }
}

export function queuePendingGatewayBomAlerts() {
  return queuePendingGatewayItemAlerts('bomAlertPending', {}, ({ itemId, date }, sku) => ({
    key: `missing-bom:${itemId}:${date}`, source: 'bom',
    title: 'Production item needs an active BOM',
    body: `${sku} had no active BOM for production on ${date}. Review its bill of materials in Item Master.`,
  }));
}

export function queuePendingGatewayPackingChoiceAlerts() {
  return queuePendingGatewayItemAlerts('packingChoiceAlertPending',
    { code: '$packingChoiceCode', type: '$packingTypeCode', capacity: '$unitsPerPack' }, ({ itemId, date, code, type, capacity }, sku) => ({
      key: `unmatched-packing:${itemId}:${date}:${type != null ? 'type-' + type : code ?? 'missing'}:${capacity ?? 'missing'}`, source: 'packing',
      title: 'HMI packing choice needs review',
      body: `${sku} posted with its BOM packaging on ${date}. HMI code ${type ?? code ?? '(missing)'} and units per pack ${capacity ?? '(missing)'} need review. Check the weighing and the item's packing options.`,
    }));
}

export async function queuePendingGatewayAlerts() {
  const records = await ProductionBlanketRoll.find({
    inventoryPosted: false,
    'inventoryRecovery.reviewRequired': true,
    'inventoryRecovery.alertPendingAt': { $type: 'date' },
  }).sort({ 'inventoryRecovery.alertPendingAt': 1 }).limit(100)
    .select('companyId inventoryRecovery.alertPendingAt').lean();
  const batches = new Map();
  for (const row of records) {
    const bucket = Math.floor(+row.inventoryRecovery.alertPendingAt / (15 * 60_000));
    const key = `${row.companyId}:${bucket}`;
    if (!batches.has(key)) batches.set(key, { companyId: row.companyId, bucket, records: [] });
    batches.get(key).records.push(row);
  }
  for (const group of batches.values()) {
    await queueOperationsAlert({
      key: `gateway-review:${group.bucket}`, companyId: group.companyId, source: 'gateway',
      title: 'Gateway inventory needs review',
      body: 'One or more saved production records could not post to stock. Open Gateway Recovery to review the reason and retry after correcting it.',
    });
    await ProductionBlanketRoll.bulkWrite(group.records.map(row => ({ updateOne: {
      filter: { _id: row._id, 'inventoryRecovery.alertPendingAt': row.inventoryRecovery.alertPendingAt },
      update: { $set: { 'inventoryRecovery.alertPendingAt': null } },
    } })), { ordered: false });
  }
  return records.length;
}

async function deliverEmail(event, send = sendMail) {
  const memberships = await Membership.find({ companyId: event.companyId, status: 'active',
    ...(event.source === 'production' ? { userId: { $in: event.recipientIds } } : {}),
  })
    .select('userId roleId')
    .populate({ path: 'roleId', match: { companyId: event.companyId, status: 'active' }, select: 'permissions isOwner' })
    .populate({ path: 'userId', match: { status: 'active', isVerified: true,
      'preferences.notifications.emailUpdates': { $ne: false },
    }, select: 'email' }).lean();
  const sent = new Set((event.emailedUsers || []).map(String));
  let retry = false;
  for (const { roleId: role, userId: user } of memberships) {
    const actor = { role, permissions: role?.permissions, userId: user?._id };
    if (!user?.email || !role || sent.has(String(user._id))
      || !(event.source === 'production' ? canReadProductionReport(actor)
        : canReceiveOperationsAlerts(actor, event.source))) continue;
    try {
      await send({ to: user.email, subject: event.title,
        html: event.html || `<p>${escapeHtml(event.body).replaceAll('\n', '<br>')}</p>` });
    } catch {
      retry = true;
      continue;
    }
    await OperationsAlert.updateOne({ _id: event._id, attempts: event.attempts }, {
      $addToSet: { emailedUsers: user._id },
    });
  }
  return { retry };
}

export async function deliverOneOperationsAlert({ sendEmail, sendPush = sendOperationsPush,
  channels = mobilePushConfigured() ? ['email', 'push'] : ['email'] } = {}) {
  const now = new Date();
  const event = await OperationsAlert.findOneAndUpdate({
    channel: { $in: channels }, nextAttemptAt: { $lte: now }, expiresAt: { $gt: now },
  }, { $set: { nextAttemptAt: new Date(+now + claimDuration) }, $inc: { attempts: 1 } },
  { new: true, sort: { nextAttemptAt: 1 } }).lean();
  if (!event) return false;
  const lease = { _id: event._id, attempts: event.attempts };
  let retry = true;
  try {
    // Old untargeted report jobs fail closed. Removing a recipient before a
    // queued delivery/retry also prevents that user from receiving it.
    if (event.source === 'production') {
      event.recipientIds = await activeProductionReportRecipientIds(event.companyId, event.recipientIds || []);
    }
    if (event.source === 'production' && !event.recipientIds.length) retry = false;
    else if (event.channel === 'email') ({ retry } = await deliverEmail(event, sendEmail));
    else {
      const result = await sendPush(event);
      retry = result.retry;
      if (['gateway', 'bom', 'packing'].includes(event.source) && result.sent === 0 && !retry && !event.pushedDevices?.length) {
        console.warn('[operations-alert:no-device-reached]', { eventId: event._id, source: event.source });
      }
    }
  } catch {
    // Provider errors must not stop the worker or affect stock transactions.
  }
  const finished = new Date();
  await OperationsAlert.updateOne(lease, { $set: !retry
    ? { doneAt: finished, nextAttemptAt: null }
    : event.attempts >= MAX_DELIVERY_ATTEMPTS
      ? { failedAt: finished, nextAttemptAt: null }
      : { nextAttemptAt: new Date(+finished + 30_000 * 2 ** event.attempts) } });
  if (retry && event.attempts >= MAX_DELIVERY_ATTEMPTS) console.warn('[operations-alert:delivery-exhausted]', {
    eventId: event._id, channel: event.channel,
  });
  return true;
}

export function startOperationsAlertWorker() {
  const enabled = process.env.ERP_OPERATION_NOTIFICATIONS_ENABLED === 'true';
  console.info('[operations-alert:startup]', { enabled, pushConfigured: mobilePushConfigured() });
  if (!enabled) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await queuePendingGatewayAlerts();
      await queuePendingGatewayBomAlerts();
      await queuePendingGatewayPackingChoiceAlerts();
      for (let index = 0; index < 10 && await deliverOneOperationsAlert(); index++);
    } catch (error) {
      console.warn('[operations-alert:worker]', { errorType: error?.name || 'Error' });
    } finally {
      running = false;
    }
  };
  setInterval(tick, 15_000).unref();
}
