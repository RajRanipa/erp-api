import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { logout, refreshToken } from '../controllers/authController.js';
import { deviceLabel } from '../utils/sessionDevice.js';
import RefreshToken from '../models/RefreshToken.js';
import User from '../models/User.js';
import { generateRefreshToken } from '../utils/tokenUtils.js';

// Use fresh keys in this isolated test process. No database connection is opened.
process.env.JWT_ACCESS_SECRET = randomUUID();
process.env.JWT_REFRESH_SECRET = randomUUID();

async function refresh(cookie) {
  const res = {
    statusCode: 200, locals: {}, cookies: {}, cleared: [],
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    cookie(name, value, options) { this.cookies[name] = { value, options }; },
    clearCookie(name) { this.cleared.push(name); },
  };
  await refreshToken({ cookies: { refreshToken: cookie }, headers: {} }, res);
  return res;
}

// Mock the collection boundary so Mongoose still casts the real filters and
// each concurrent reader gets an independent snapshot of the session row.
function fixture(t) {
  const user = { _id: new mongoose.Types.ObjectId(), status: 'active', isVerified: true };
  const cookie = generateRefreshToken(user);
  const row = {
    _id: new mongoose.Types.ObjectId(), userId: user._id,
    sessionId: jwt.decode(cookie).sessionId, token: RefreshToken.hashToken(cookie),
    expiresAt: new Date(Date.now() + 60000),
  };
  const matches = filter => Object.entries(filter).every(([key, value]) =>
    key === 'expiresAt' ? row.expiresAt > value.$gt : String(row[key]) === String(value));
  t.mock.method(User.collection, 'findOne', async () => ({ ...user }));
  const read = t.mock.method(RefreshToken.collection, 'findOne', async filter =>
    matches(filter) ? { ...row } : null);
  const write = t.mock.method(RefreshToken.collection, 'updateOne', async (filter, update) => {
    if (!matches(filter)) return { matchedCount: 0 };
    Object.assign(row, update.$set);
    return { matchedCount: 1 };
  });
  t.mock.method(RefreshToken.collection, 'deleteOne', async filter => {
    if (!matches(filter)) return { deletedCount: 0 };
    row.token = null;
    return { deletedCount: 1 };
  });
  return { cookie, row, user, read, write };
}

function assertStale(res) {
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'REFRESH_INVALID');
  assert.deepEqual(res.cookies, {});
  assert.deepEqual(res.cleared, []);
}

test('overlapping tabs rotate once and late or replayed requests leave the new cookies intact', async t => {
  const { cookie, row, write } = fixture(t);
  const oldSession = { ...row };
  const results = await Promise.all([refresh(cookie), refresh(cookie)]);
  const [winner, loser] = results.sort((a, b) => a.statusCode - b.statusCode);
  assert.equal(winner.statusCode, 200);
  assertStale(loser);
  assert.equal(write.mock.callCount(), 2);
  for (const { arguments: [filter] } of write.mock.calls) {
    assert.deepEqual(filter._id, oldSession._id);
    assert.deepEqual(filter.userId, oldSession.userId);
    assert.equal(filter.sessionId, oldSession.sessionId);
    assert.equal(filter.token, oldSession.token);
    assert.ok(filter.expiresAt.$gt instanceof Date);
  }
  const next = winner.cookies.refreshToken;
  assert.equal(next.options.maxAge, 30 * 24 * 60 * 60 * 1000);
  assert.equal(winner.cookies.accessToken.options.maxAge, 15 * 60 * 1000);
  assert.ok(winner.body.accessTokenExpireAt > Date.now());
  assert.equal(winner.body.sessionId, String(row._id));
  assert.equal(jwt.decode(winner.cookies.accessToken.value).sid, winner.body.sessionId);
  assert.equal(jwt.decode(next.value).sid, winner.body.sessionId);
  assert.notEqual(row.sessionId, oldSession.sessionId);
  assert.equal(row.token, RefreshToken.hashToken(next.value));
  assertStale(await refresh(cookie));
  assert.equal((await refresh(next.value)).statusCode, 200);
});

test('logout clears both local cookies even when the database cannot revoke the session', async t => {
  const { cookie } = fixture(t);
  RefreshToken.collection.deleteOne.mock.mockImplementationOnce(async () => {
    throw Object.assign(new Error('private details'), { name: 'MongoNetworkError' });
  });
  const res = {
    locals: {}, cleared: [],
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; },
    clearCookie(name) { this.cleared.push(name); },
  };
  await logout({ cookies: { refreshToken: cookie } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'LOGOUT_LOCAL_ONLY');
  assert.deepEqual(res.cleared, ['accessToken', 'refreshToken']);
  assert.doesNotMatch(JSON.stringify(res.body), /private details/);
});

test('device labels distinguish native apps and browsers without echoing raw client data', () => {
  assert.equal(deviceLabel('OrientERP/1 (Android 15; Samsung SM-123)'), 'Orient ERP on Android 15 · Samsung SM-123');
  assert.equal(deviceLabel('OrientERP/1 (iOS 18.2)'), 'Orient ERP on iOS 18.2');
  assert.equal(deviceLabel('Orient Factory Mobile iOS'), 'Orient ERP on iOS');
  assert.equal(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1'), 'Safari on iPhone');
  assert.equal(deviceLabel('Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Safari/537.36 Edg/131.0'), 'Edge on Windows');
  assert.equal(deviceLabel('OrientERP/1 (Android 15; <private data>)'), 'Orient ERP app');
  assert.equal(deviceLabel('unrecognized-client-secret'), 'Unknown device');
});

test('database read and write failures leave the session available for retry', async t => {
  const { cookie, read, write } = fixture(t);
  for (const operation of [read, write]) {
    operation.mock.mockImplementationOnce(async () => {
      throw Object.assign(new Error('private details'), { name: 'MongoNetworkError' });
    });
    const res = await refresh(cookie);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, 'REFRESH_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(res.body), /private details/);
    assert.equal(res.locals.backendFailureType, 'database');
    assert.deepEqual(res.cookies, {});
    assert.deepEqual(res.cleared, []);
  }
  assert.equal((await refresh(cookie)).statusCode, 200);
});

test('missing, malformed, expired and revoked refresh tokens cannot renew a session', async t => {
  const { cookie, user, row, write } = fixture(t);
  const missing = await refresh();
  assert.equal(missing.statusCode, 401);
  assert.equal(missing.body.code, 'REFRESH_REQUIRED');
  const expired = jwt.sign({ ...jwt.decode(cookie), exp: 1 }, process.env.JWT_REFRESH_SECRET);
  for (const invalid of ['bad-token', expired]) {
    const res = await refresh(invalid);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, 'REFRESH_INVALID');
    assert.deepEqual(res.cookies, {});
  }
  user.tokenVersion = 1;
  const revoked = await refresh(cookie);
  assert.equal(revoked.statusCode, 401);
  assert.equal(revoked.body.code, 'SESSION_REVOKED');
  assert.deepEqual(revoked.cookies, {});
  assert.equal(row.token, null);
  assert.equal(write.mock.callCount(), 0);
});
