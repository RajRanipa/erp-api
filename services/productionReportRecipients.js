import mongoose from 'mongoose';
import Membership from '../models/Membership.js';
import '../models/User.js';
import '../models/Role.js';
import ProductionReportSettings from '../models/ProductionReportSettings.js';
import { AppError } from '../utils/errorHandler.js';
import { formatDisplayName } from '../utils/displayName.js';
import { permissionImplies } from './accessControlService.js';

export const canReadProductionReport = actor => actor?.isOwner === true
  || actor?.role?.isOwner === true || permissionImplies(actor?.permissions, 'production:read');

async function eligibleUsers(companyId, ids) {
  const memberships = await Membership.find({ companyId, status: 'active',
    ...(ids ? { userId: { $in: ids } } : {}),
  }).select('userId roleId')
    .populate({ path: 'roleId', match: { companyId, status: 'active' }, select: 'isOwner permissions' })
    .populate({ path: 'userId', match: { status: 'active', isVerified: true }, select: 'fullName email preferences.notifications.emailUpdates' })
    .lean();
  return memberships.filter(({ roleId: role, userId }) => userId && role
    && canReadProductionReport({ role, permissions: role.permissions })).map(({ userId }) => userId);
}

export async function getProductionReportSettings(companyId) {
  const [settings, users] = await Promise.all([
    ProductionReportSettings.findById(companyId).select('recipientIds').lean(),
    eligibleUsers(companyId),
  ]);
  const recipients = users.map(user => ({ id: String(user._id), name: formatDisplayName(user.fullName || ''),
    email: user.email, emailEnabled: user.preferences?.notifications?.emailUpdates !== false,
  })).sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
  const valid = new Set(recipients.map(user => user.id));
  return { recipients, recipientIds: (settings?.recipientIds || []).map(String).filter(id => valid.has(id)) };
}

export async function saveProductionReportSettings(companyId, userId, recipientIds) {
  if (!Array.isArray(recipientIds) || recipientIds.length > 100
    || recipientIds.some(id => typeof id !== 'string' || !mongoose.isObjectIdOrHexString(id))) {
    throw new AppError('Select up to 100 valid report recipients.', { statusCode: 400, code: 'INVALID_REPORT_RECIPIENTS' });
  }
  const ids = [...new Set(recipientIds.map(id => id.toLowerCase()))];
  if (ids.length && (await eligibleUsers(companyId, ids)).length !== ids.length) {
    throw new AppError('Only active members with production access can receive reports. Reload the list and try again.',
      { statusCode: 422, code: 'INELIGIBLE_REPORT_RECIPIENT' });
  }
  await ProductionReportSettings.updateOne({ _id: companyId }, { $set: { recipientIds: ids, updatedBy: userId } }, { upsert: true });
  return { recipientIds: ids };
}

export async function activeProductionReportRecipientIds(companyId, queuedIds) {
  if (queuedIds && !queuedIds.length) return [];
  const settings = await ProductionReportSettings.findById(companyId).select('recipientIds').lean();
  const selected = settings?.recipientIds || [];
  if (!selected.length) return [];
  const queued = queuedIds && new Set(queuedIds.map(String));
  const ids = queued ? selected.filter(id => queued.has(String(id))) : selected;
  if (!ids.length) return [];
  // Queue-time view excludes people who have already lost production access.
  // Delivery also rechecks role, status, verification, and channel settings.
  return queued ? ids : (await eligibleUsers(companyId, ids)).map(user => user._id);
}

export async function* companiesReceivingProductionReports() {
  for await (const { _id } of ProductionReportSettings.find({ 'recipientIds.0': { $exists: true } }).select('_id').lean().cursor()) {
    yield _id;
  }
}
