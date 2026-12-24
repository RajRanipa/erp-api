import mongoose from 'mongoose';
import Permission from '../models/Permission.js';
import Role from '../models/Role.js';
import Membership from '../models/Membership.js';
import { ALL_PERMISSION_KEYS, normalizeRoleKey } from '../config/permissionCatalog.js';
import {
  canManageRole,
  findCompanyRole,
  permissionImplies,
  resolveAccessContext,
} from '../services/accessControlService.js';
import { recordUserAudit } from '../utils/userAudit.js';
import { handleError } from '../utils/errorHandler.js';

const roleDto = (role, memberCount = 0) => ({
  id: String(role._id),
  _id: String(role._id),
  key: role.key,
  name: role.name,
  description: role.description || '',
  rank: role.rank,
  isSystem: Boolean(role.isSystem),
  isOwner: Boolean(role.isOwner),
  status: role.status,
  permissions: role.permissions || [],
  memberCount,
  createdAt: role.createdAt,
  updatedAt: role.updatedAt,
});

function invalidPermissions(res, keys) {
  const invalidKeys = keys.map(key => typeof key === 'string' ? key : '(invalid value)');
  return res.status(400).json({
    status: false,
    message: `The permission catalog does not recognize ${invalidKeys.join(', ')}.`,
    code: 'INVALID_ROLE_PERMISSIONS',
    invalidKeys,
  });
}

async function getActorContext(req) {
  return req.authContext || resolveAccessContext({
    userId: req.user.userId,
    companyId: req.user.companyId,
  });
}

async function resolveRole(req, reference) {
  return findCompanyRole(req.user.companyId, reference);
}

export const listPermissions = async (req, res) => {
  try {
    const { q = '', module = '' } = req.query;
    const filter = { status: 'active', key: { $in: ALL_PERMISSION_KEYS } };
    if (module) filter.module = String(module).trim().toLowerCase();
    if (q) {
      const escaped = String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { key: new RegExp(escaped, 'i') },
        { label: new RegExp(escaped, 'i') },
      ];
    }
    const permissions = await Permission.find(filter)
      .select('key label description module')
      .sort({ module: 1, key: 1 })
      .lean();
    return res.json({ status: true, permissions });
  } catch (error) {
    return handleError(res, error, req);
  }
};

export const listRoles = async (req, res) => {
  try {
    const roles = await Role.find({ companyId: req.user.companyId, status: 'active' })
      .sort({ rank: -1, name: 1 })
      .lean();
    const counts = await Membership.aggregate([
      {
        $match: {
          companyId: new mongoose.Types.ObjectId(req.user.companyId),
          status: 'active',
        },
      },
      { $group: { _id: '$roleId', count: { $sum: 1 } } },
    ]);
    const countByRole = new Map(counts.map((row) => [String(row._id), row.count]));
    return res.json({
      status: true,
      roles: roles.map((role) => roleDto(role, countByRole.get(String(role._id)) || 0)),
    });
  } catch (error) {
    return handleError(res, error, req);
  }
};

export const listAssignableRoles = async (req, res) => {
  const canAssign = req.user.isOwner
    || permissionImplies(req.user.permissions, 'users:invite:create')
    || permissionImplies(req.user.permissions, 'users:update:role');
  if (!canAssign) {
    return res.status(403).json({ status: false, message: 'You cannot assign company roles.' });
  }
  const actor = await getActorContext(req);
  const roles = await Role.find({ companyId: req.user.companyId, status: 'active' })
    .sort({ rank: -1, name: 1 })
    .lean();
  return res.json({
    status: true,
    roles: roles
      .filter((role) => canManageRole(actor, role))
      .map((role) => roleDto(role)),
  });
};

export const createRole = async (req, res) => {
  try {
    const actor = await getActorContext(req);
    const key = normalizeRoleKey(req.body?.key || req.body?.name);
    const name = String(req.body?.name || '').trim();
    const description = String(req.body?.description || '').trim();
    const rank = Math.max(1, Math.min(Number(req.body?.rank) || 20, 99));
    const requestedPermissions = Array.isArray(req.body?.permissions) ? req.body.permissions : [];
    const permissions = [...new Set(requestedPermissions)];

    if (!key || key === 'owner' || name.length < 2 || name.length > 80) {
      return res.status(400).json({ status: false, message: 'A valid role name is required.' });
    }
    if (!actor.isOwner && rank >= Number(actor.role?.rank || 0)) {
      return res.status(403).json({ status: false, message: 'A role cannot have equal or greater authority than your role.' });
    }
    const invalid = permissions.filter(key => !ALL_PERMISSION_KEYS.includes(key));
    if (invalid.length) return invalidPermissions(res, invalid);
    if (!actor.isOwner && permissions.some(key => !permissionImplies(actor.permissions, key))) {
      return res.status(403).json({ status: false, message: 'You cannot grant permissions you do not hold.' });
    }

    const role = await Role.create({
      companyId: req.user.companyId,
      key,
      name,
      description,
      rank,
      permissions,
      createdBy: req.user.userId,
      updatedBy: req.user.userId,
    });
    await recordUserAudit(req, 'role.created', { metadata: { roleId: role._id, key } });
    return res.status(201).json({ status: true, data: roleDto(role) });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ status: false, message: 'A role with this key already exists.' });
    }
    return handleError(res, error, req);
  }
};

export const updateRole = async (req, res) => {
  try {
    const role = await resolveRole(req, req.params.id);
    if (!role) return res.status(404).json({ status: false, message: 'Role not found.' });
    if (role.isOwner) {
      return res.status(400).json({ status: false, message: 'The owner role is protected.' });
    }
    const actor = await getActorContext(req);
    if (!canManageRole(actor, role, { allowEqual: true })) {
      return res.status(403).json({ status: false, message: 'You cannot manage this role.' });
    }

    if (typeof req.body?.name === 'string') role.name = req.body.name.trim();
    if (typeof req.body?.description === 'string') role.description = req.body.description.trim();
    if (req.body?.rank !== undefined) {
      const nextRank = Math.max(1, Math.min(Number(req.body.rank) || role.rank, 99));
      if (!actor.isOwner && nextRank >= Number(actor.role?.rank || 0)) {
        return res.status(403).json({ status: false, message: 'Role rank exceeds your authority.' });
      }
      role.rank = nextRank;
    }
    role.updatedBy = req.user.userId;
    await role.save();
    await recordUserAudit(req, 'role.updated', { metadata: { roleId: role._id } });
    return res.json({ status: true, data: roleDto(role) });
  } catch (error) {
    return handleError(res, error, req);
  }
};

export const deleteRole = async (req, res) => {
  try {
    const role = await resolveRole(req, req.params.id);
    if (!role) return res.status(404).json({ status: false, message: 'Role not found.' });
    if (role.isOwner) {
      return res.status(400).json({ status: false, message: 'The owner role is protected.' });
    }
    if (!canManageRole(await getActorContext(req), role)) {
      return res.status(403).json({ status: false, message: 'You cannot archive this role.' });
    }
    const memberCount = await Membership.countDocuments({ roleId: role._id });
    if (memberCount) {
      return res.status(409).json({
        status: false,
        message: 'Move all assigned members to another role before archiving this role.',
      });
    }
    role.status = 'archived';
    role.updatedBy = req.user.userId;
    await role.save();
    await recordUserAudit(req, 'role.archived', { metadata: { roleId: role._id } });
    return res.json({ status: true, message: 'Role archived.' });
  } catch (error) {
    return handleError(res, error, req);
  }
};

export const getRolePermissions = async (req, res) => {
  const role = await resolveRole(req, req.params.role);
  if (!role) return res.status(404).json({ status: false, message: 'Role not found.' });
  return res.json({ status: true, role: roleDto(role), permissions: role.permissions || [] });
};

export const getRolePermissionsbyRole = async (req, res) => (
  res.json({
    status: true,
    role: req.user.role,
    roleId: req.user.roleId,
    permissions: req.user.permissions || [],
  })
);

export const setRolePermissions = async (req, res) => {
  try {
    const reference = req.params.id || req.body?.roleId || req.body?.role;
    const role = await resolveRole(req, reference);
    if (!role) return res.status(404).json({ status: false, message: 'Role not found.' });
    if (role.isOwner) {
      return res.status(400).json({ status: false, message: 'Owner permissions are always unrestricted.' });
    }
    const actor = await getActorContext(req);
    if (!canManageRole(actor, role)) {
      return res.status(403).json({ status: false, message: 'You cannot manage this role.' });
    }
    const requestedKeys = req.body?.keys ?? req.body?.permissions;
    if (!Array.isArray(requestedKeys)) {
      return res.status(400).json({ status: false, message: 'permissions must be an array.' });
    }
    const keys = [...new Set(requestedKeys)];
    // The editor submits the full role, including legacy grants that are no longer assignable.
    const existing = new Set(role.permissions);
    const invalid = keys.filter(key => !ALL_PERMISSION_KEYS.includes(key) && !existing.has(key));
    if (invalid.length) return invalidPermissions(res, invalid);
    if (!actor.isOwner && keys.some(key => ALL_PERMISSION_KEYS.includes(key) && !permissionImplies(actor.permissions, key))) {
      return res.status(403).json({ status: false, message: 'You cannot grant permissions you do not hold.' });
    }
    role.permissions = keys;
    role.updatedBy = req.user.userId;
    await role.save();
    await recordUserAudit(req, 'role.permissions_updated', {
      metadata: { roleId: role._id, permissionCount: keys.length },
    });
    return res.json({
      status: true,
      message: 'Role permissions updated.',
      role: roleDto(role),
      assigned: role.permissions,
    });
  } catch (error) {
    return handleError(res, error, req);
  }
};
