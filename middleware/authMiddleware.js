import jwt from 'jsonwebtoken';
import RefreshToken from '../models/RefreshToken.js';
import { permissionImplies, resolveAccessContext } from '../services/accessControlService.js';
import { reportBackendWorkerFailure } from '../services/backendIncidentService.js';
import { formatDisplayName } from '../utils/displayName.js';

const authContextCache = new Map();
const authCacheTtlMs = () => Math.min(
  Math.max(Number(process.env.AUTH_CONTEXT_CACHE_TTL_MS || 30000), 0),
  30000,
);
const authCacheKey = decoded => [
  decoded.userId,
  decoded.companyId || '',
  Number(decoded.tokenVersion || 0),
  Number(decoded.membershipVersion || 0),
].join(':');

async function resolveCachedAccessContext(decoded) {
  const ttlMs = authCacheTtlMs();
  if (!ttlMs) {
    return resolveAccessContext({
      userId: decoded.userId,
      companyId: decoded.companyId || null,
    });
  }
  const key = authCacheKey(decoded);
  const now = Date.now();
  const cached = authContextCache.get(key);
  if (cached && cached.expiresAt > now) return cached.promise;

  const promise = resolveAccessContext({
    userId: decoded.userId,
    companyId: decoded.companyId || null,
  });
  authContextCache.set(key, { expiresAt: now + ttlMs, promise });
  try {
    const context = await promise;
    if (!context) authContextCache.delete(key);
    if (authContextCache.size > 1000) {
      for (const [cacheKey, entry] of authContextCache) {
        if (entry.expiresAt <= now) authContextCache.delete(cacheKey);
      }
      while (authContextCache.size > 1000) {
        authContextCache.delete(authContextCache.keys().next().value);
      }
    }
    return context;
  } catch (error) {
    authContextCache.delete(key);
    throw error;
  }
}

const auth = async (req, res, next) => {
  const token = req.cookies?.accessToken;
  if (!token) {
    return res.status(401).json({
      status: false,
      code: 'AUTH_REQUIRED',
      message: 'Authentication is required.',
    });
  }

  try {
    const authStartedAt = process.hrtime.bigint();
    const decoded = jwt.verify(token, process.env.JWT_ACCESS_SECRET);
    // The session row survives token rotation. Check it outside the role cache
    // so a remote sign-out is effective on the next authenticated request.
    // Older access tokens receive a sid on their next renewal (within 15 min).
    const [context, login] = await Promise.all([
      resolveCachedAccessContext(decoded),
      decoded.sid ? RefreshToken.exists({
        _id: decoded.sid,
        userId: decoded.userId,
        tokenVersion: decoded.tokenVersion || 0,
        expiresAt: { $gt: new Date() },
        // During first-time setup the initial session has no company yet.
        companyId: { $in: [decoded.companyId || null, null] },
      }) : null,
    ]);
    const authElapsedMs = Number(process.hrtime.bigint() - authStartedAt) / 1e6;
    res.locals.serverTimings?.push(`auth;dur=${authElapsedMs.toFixed(2)}`);

    if (decoded.sid && !login) {
      return res.status(401).json({ status: false, code: 'SESSION_REVOKED', message: 'This device was signed out.' });
    }
    req.authSessionId = decoded.sid || null;
    req.accessTokenExpireAt = decoded.exp ? decoded.exp * 1000 : undefined;

    if (!context?.user) {
      return res.status(401).json({ status: false, code: 'USER_NOT_FOUND', message: 'User not found.' });
    }
    if (context.user.status !== 'active') {
      return res.status(403).json({ status: false, code: 'ACCOUNT_INACTIVE', message: 'This account is not active.' });
    }
    if (!context.user.isVerified) {
      return res.status(403).json({ status: false, code: 'EMAIL_UNVERIFIED', message: 'Email verification is required.' });
    }
    if (Number(decoded.tokenVersion || 0) !== Number(context.user.tokenVersion || 0)) {
      return res.status(401).json({ status: false, code: 'SESSION_REVOKED', message: 'This session has been revoked.' });
    }
    if (context.companyId && (!context.membership || context.membership.status !== 'active')) {
      return res.status(403).json({
        status: false,
        code: 'MEMBERSHIP_INACTIVE',
        message: 'Your membership in this company is not active.',
      });
    }
    if (context.companyId && !context.role) {
      return res.status(403).json({ status: false, code: 'ROLE_INACTIVE', message: 'Your company role is not active.' });
    }
    if (
      context.membership
      && Number(decoded.membershipVersion || 0) !== Number(context.membership.accessVersion || 0)
    ) {
      return res.status(401).json({
        status: false,
        code: 'MEMBERSHIP_SESSION_REVOKED',
        message: 'Company access changed. Please log in again.',
      });
    }

    req.user = {
      userId: String(context.user._id),
      email: context.user.email,
      fullName: formatDisplayName(context.user.fullName),
      companyId: context.companyId ? String(context.companyId) : null,
      membershipId: context.membership?._id ? String(context.membership._id) : null,
      roleId: context.role?._id ? String(context.role._id) : null,
      role: context.roleKey,
      roleName: context.role?.name || context.roleKey,
      roleRank: context.role?.rank || (context.isOwner ? 100 : 0),
      isOwner: context.isOwner,
      permissions: context.permissions,
      tokenVersion: context.user.tokenVersion || 0,
      isSetupCompleted: Boolean(context.user.isSetupCompleted),
    };
    req.authContext = context;
    return next();
  } catch (error) {
    const expired = error?.name === 'TokenExpiredError';
    if (!expired && !['JsonWebTokenError', 'NotBeforeError'].includes(error?.name)) {
      reportBackendWorkerFailure('Authentication', error);
      return res.status(503).json({
        status: false, code: 'AUTH_UNAVAILABLE', message: 'Unable to check your session. Please retry.',
      });
    }
    return res.status(expired ? 401 : 403).json({
      status: false,
      code: expired ? 'ACCESS_TOKEN_EXPIRED' : 'ACCESS_TOKEN_INVALID',
      message: expired ? 'Your session has expired.' : 'The access token is invalid.',
    });
  }
};

export const roleAuth = (...requiredPerms) => (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      status: false,
      code: 'AUTH_CONTEXT_MISSING',
      message: 'Authentication must run before authorization.',
    });
  }

  if (req.user.isOwner) return next();

  const required = requiredPerms.flat().filter(Boolean);
  const allowed = new Set(req.user.permissions || []);
  const authorized = required.length === 0
    || required.every((permission) => permissionImplies(allowed, permission));

  if (!authorized) {
    return res.status(403).json({
      status: false,
      code: 'INSUFFICIENT_PERMISSION',
      message: 'You do not have permission to perform this action.',
      required,
    });
  }

  return next();
};

export default auth;
