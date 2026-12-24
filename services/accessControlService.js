import mongoose from 'mongoose';
import Permission from '../models/Permission.js';
import Role from '../models/Role.js';
import Membership from '../models/Membership.js';
import User from '../models/User.js';
import {
  ALL_PERMISSION_KEYS,
  PERMISSION_CATALOG,
  normalizeRoleKey,
} from '../config/permissionCatalog.js';

const objectId = (value) => (
  mongoose.isValidObjectId(value) ? new mongoose.Types.ObjectId(value) : null
);

export function migrateLegacyBomPermissions() {
  // Each role receives only the BOM actions its production grants previously allowed.
  // Updating the version with the grants makes retries safe after an administrator revokes access.
  const oldGrants = [
    ['production:read', ['bom:read']],
    ['production:create', ['bom:create', 'bom:update']],
    ['production:update', ['bom:activate']],
  ];
  const permissions = { $ifNull: ['$permissions', []] };
  const bomGrants = oldGrants.map(([key, grants]) => ({
    $cond: [
      { $or: [{ $in: [key, permissions] }, { $in: ['production:full', permissions] }] },
      grants,
      [],
    ],
  }));
  return Role.updateMany({ isOwner: { $ne: true }, permissionSchemaVersion: { $exists: false } }, [
    { $set: {
      permissions: { $setUnion: [permissions, ...bomGrants] },
      permissionSchemaVersion: 1,
      __v: { $add: [{ $ifNull: ['$__v', 0] }, 1] },
    } },
  ]);
}

export async function syncPermissionCatalog({ count = true } = {}) {
  const desired = PERMISSION_CATALOG.map(({ key, label, description, module }) => ({
    key, label, description, module, status: 'active', system: true,
  }));
  const missingOrChanged = async () => {
    const definitions = await Permission.find({ key: { $in: ALL_PERMISSION_KEYS } })
      .select('key label description module status system -_id').lean();
    const byKey = new Map(definitions.map(definition => [definition.key, definition]));
    return desired.filter(({ key, ...fields }) => {
      const existing = byKey.get(key);
      return !existing || Object.entries(fields).some(([field, value]) => existing[field] !== value);
    });
  };
  // A second server can start with this same catalog during a rolling deploy.
  for (let attempt = 0; ; attempt += 1) {
    const changed = await missingOrChanged();
    if (!changed.length) break;
    try {
      await Permission.bulkWrite(changed.map(({ key, ...fields }) => ({
        updateOne: { filter: { key }, update: { $set: fields }, upsert: true },
      })), { ordered: false });
      break;
    } catch (error) {
      if (error?.code !== 11000 || attempt >= 2) throw error;
    }
  }
  return count ? Permission.countDocuments({ status: 'active' }) : undefined;
}

export async function ensureCompanyRoles(companyId, actorId = null) {
  const scopedCompanyId = objectId(companyId);
  if (!scopedCompanyId) throw new Error('A valid companyId is required');

  await syncPermissionCatalog();

  // Bootstrap only the protected owner when a workspace is created. All other
  // company roles and grants are managed as database records in the ERP.
  if (!await Role.exists({ companyId: scopedCompanyId, isOwner: true, status: 'active' })) {
    await Role.updateOne(
      { companyId: scopedCompanyId, key: 'owner', isOwner: true },
      { $setOnInsert: { companyId: scopedCompanyId, key: 'owner', name: 'Owner',
        description: 'Protected workspace owner.', rank: 100, isSystem: true, isOwner: true,
        permissions: ALL_PERMISSION_KEYS, status: 'active', createdBy: objectId(actorId) } },
      { upsert: true },
    );
  }

  return Role.find({ companyId: scopedCompanyId, status: 'active' })
    .sort({ rank: -1, name: 1 })
    .lean();
}

export async function findCompanyRole(companyId, roleReference) {
  const scopedCompanyId = objectId(companyId);
  if (!scopedCompanyId || !roleReference) return null;

  const filter = { companyId: scopedCompanyId, status: 'active' };
  if (mongoose.isValidObjectId(roleReference)) {
    filter._id = roleReference;
  } else {
    filter.key = normalizeRoleKey(roleReference);
  }
  return Role.findOne(filter);
}

export async function ensureLegacyMembership(user) {
  if (!user?.companyId || !user?._id) return null;

  // Translate the legacy name only to an existing company role; never grant
  // privileges or recreate an archived role from a configuration file.
  const role = await findCompanyRole(user.companyId, user.role);
  if (!role) return null;

  return Membership.findOneAndUpdate(
    { userId: user._id, companyId: user.companyId },
    {
      $setOnInsert: {
        userId: user._id,
        companyId: user.companyId,
        roleId: role._id,
        status: user.status === 'active' ? 'active' : 'disabled',
        isDefault: true,
        joinedAt: user.createdAt || new Date(),
      },
    },
    { upsert: true, new: true },
  ).populate('roleId');
}

export async function resolveAccessContext({ userId, companyId = null }) {
  if (!mongoose.isValidObjectId(userId)) return null;

  const suppliedCompanyId = objectId(companyId);
  const userPromise = User.findById(userId)
    .select('_id email fullName status isVerified tokenVersion companyId role isSetupCompleted')
    .lean();
  const membershipPromise = suppliedCompanyId
    ? Membership.findOne({ userId, companyId: suppliedCompanyId })
      .populate('roleId')
      .lean()
    : Promise.resolve(null);
  const [user, suppliedMembership] = await Promise.all([userPromise, membershipPromise]);

  if (!user) return null;

  const requestedCompanyId = suppliedCompanyId || objectId(user.companyId);
  let membership = suppliedMembership;

  if (requestedCompanyId && !suppliedCompanyId) {
    membership = await Membership.findOne({
      userId: user._id,
      companyId: requestedCompanyId,
    }).populate('roleId').lean();

  }
  if (!membership && requestedCompanyId
    && user.companyId && String(user.companyId) === String(requestedCompanyId)) {
    membership = await ensureLegacyMembership(user);
  }

  const storedRole = membership?.roleId;
  const role = storedRole?.status === 'active'
    && String(storedRole.companyId) === String(requestedCompanyId) ? storedRole : null;
  const roleKey = role?.key || 'unassigned';
  const isOwner = membership?.status === 'active' && role?.isOwner === true;
  const maySetUpWorkspace = !requestedCompanyId && !user.isSetupCompleted && user.role === 'owner';
  const permissions = isOwner
    ? ALL_PERMISSION_KEYS
    : maySetUpWorkspace ? ['companies:create']
      : membership?.status === 'active' ? [...new Set(role?.permissions || [])] : [];

  return {
    user,
    membership,
    role,
    companyId: requestedCompanyId,
    roleKey,
    isOwner,
    permissions,
  };
}

export function permissionImplies(allowedPermissions, requiredPermission) {
  const allowed = allowedPermissions instanceof Set
    ? allowedPermissions
    : new Set(allowedPermissions || []);
  if (allowed.has(requiredPermission)) return true;
  const resource = String(requiredPermission || '').split(':')[0];
  return Boolean(resource && allowed.has(`${resource}:full`));
}

export function canManageRole(actorContext, targetRole, { allowEqual = false } = {}) {
  if (!actorContext || !targetRole) return false;
  if (actorContext.isOwner) return true;
  if (targetRole.isOwner) return false;
  const actorRank = Number(actorContext.role?.rank || 0);
  const targetRank = Number(targetRole.rank || 0);
  return allowEqual ? actorRank >= targetRank : actorRank > targetRank;
}

export async function countActiveOwners(companyId, excludedUserId = null) {
  const ownerRole = await Role.findOne({ companyId, isOwner: true, status: 'active' }).select('_id');
  if (!ownerRole) return 0;
  const filter = { companyId, roleId: ownerRole._id, status: 'active' };
  if (excludedUserId) filter.userId = { $ne: excludedUserId };
  return Membership.countDocuments(filter);
}
