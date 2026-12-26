import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { apiContext } from '../middleware/apiMiddleware.js';
import Company from '../models/Company.js';
import Membership from '../models/Membership.js';
import RefreshToken from '../models/RefreshToken.js';
import Role from '../models/Role.js';
import User from '../models/User.js';
import authRoutes from '../routes/authRoutes.js';
import { expressErrorHandler } from '../utils/errorHandler.js';

const chrome = {
  agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  ip: '192.0.2.10',
};
const android = { agent: 'OrientERP/1 (Android 14; Samsung SM-123)', ip: '192.0.2.11' };
const idleSeconds = 30 * 24 * 60 * 60;

function assertLifetime({ cookies, setCookies }) {
  for (const [name, seconds] of [['accessToken', 15 * 60], ['refreshToken', idleSeconds]]) {
    const claims = jwt.decode(cookies[name]);
    assert.equal(claims.exp - claims.iat, seconds);
    const header = setCookies.find(value => value.startsWith(name + '='));
    assert.ok(header.includes('Max-Age=' + seconds + ';'));
    assert.ok(header.includes('HttpOnly'));
  }
}

test('web and Android sessions rotate independently and support immediate per-device revocation', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 30_000,
}, async t => {
  // Accept only a loopback port, never an application database URI.
  const port = Number(process.env.AUTH_LOCAL_MONGO_PORT || 28149);
  assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535);
  const db = 'orient_auth_test_' + new mongoose.Types.ObjectId();
  process.env.JWT_ACCESS_SECRET = randomUUID();
  process.env.JWT_REFRESH_SECRET = randomUUID();
  await mongoose.connect(`mongodb://127.0.0.1:${port}/${db}?directConnection=true`, { serverSelectionTimeoutMS: 5000 });
  let server;
  try {
    await RefreshToken.init();
    const { insertedId: companyId } = await Company.collection.insertOne({
      companyName: 'Test Company', isSetupCompleted: true,
    });
    const role = await Role.create({ companyId, key: 'operator', name: 'Operator', permissions: ['dashboard:read'] });
    async function account(name) {
      const credentials = { email: name + '@example.invalid', password: randomUUID() };
      const user = await User.create({
        ...credentials, companyId, fullName: name, isVerified: true, status: 'active',
      });
      await Membership.create({ userId: user._id, companyId, roleId: role._id });
      return credentials;
    }
    const [primary, other] = await Promise.all([account('primary'), account('other')]);

    const app = express();
    app.set('trust proxy', 'loopback');
    app.use(apiContext, express.json(), cookieParser());
    app.use('/auth', authRoutes);
    app.use(expressErrorHandler);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/auth/`;
    async function request(device, path, method = 'GET', body) {
      const response = await fetch(base + path, {
        method,
        headers: {
          'user-agent': device.agent, 'x-forwarded-for': device.ip,
          cookie: Object.entries(device.cookies || {}).map(([name, value]) => name + '=' + value).join('; '),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const setCookies = response.headers.getSetCookie();
      const cookies = Object.fromEntries(setCookies.map(value => value.split(';', 1)[0].split('=')));
      return {
        status: response.status, body: await response.json(), cookies, setCookies,
        retryAfter: Number(response.headers.get('retry-after')),
      };
    }
    async function signIn(device, credentials = primary) {
      const result = await request(device, 'login', 'POST', credentials);
      assert.equal(result.status, 200);
      assertLifetime(result);
      return { ...device, cookies: result.cookies };
    }
    async function sessions(device) {
      // Mobile may send only the access cookie on protected requests.
      const res = await request({ ...device, cookies: { accessToken: device.cookies.accessToken } }, 'sessions');
      assert.equal(res.status, 200);
      const rows = res.body.data;
      assert.equal(rows.filter(row => row.current).length, 1);
      for (const row of rows) {
        assert.equal(typeof row.sessionId, 'string');
        assert.ok(row.sessionId);
        assert.ok(Date.parse(row.updatedAt) >= Date.parse(row.createdAt));
        assert.ok(Date.parse(row.expiresAt) > Date.now() + (idleSeconds - 60) * 1000);
        assert.ok(!('token' in row || 'refreshToken' in row || 'accessToken' in row));
      }
      return rows;
    }
    const current = rows => rows.find(row => row.current);
    async function rotate(device) {
      const result = await request(device, 'refresh-token', 'POST');
      assert.equal(result.status, 200);
      assertLifetime(result);
      assert.ok(result.cookies.refreshToken !== device.cookies.refreshToken);
      assert.equal(result.body.data.sessionId, jwt.decode(result.cookies.accessToken).sid);
      return { ...device, cookies: result.cookies };
    }
    async function denied(device) {
      assert.equal((await request(device, 'checkAuth')).status, 401);
      assert.equal((await request(device, 'refresh-token', 'POST')).status, 401);
    }

    const web = await signIn(chrome);
    const phone = await signIn(android);
    const foreign = await signIn(chrome, other);
    const webList = await sessions(web);
    const phoneList = await sessions(phone);
    const webRow = current(webList);
    const phoneRow = current(phoneList);
    assert.equal(webList.length, 2);
    assert.equal(phoneList.length, 2);
    assert.notEqual(webRow.sessionId, phoneRow.sessionId);
    assert.equal(webRow.ip, chrome.ip);
    assert.equal(phoneRow.ip, android.ip);
    assert.match(webRow.device, /Chrome.*macOS/i);
    assert.match(phoneRow.device, /Orient.*Android 14.*Samsung SM-123/i);
    const mixed = await request({
      ...web, cookies: { accessToken: web.cookies.accessToken, refreshToken: phone.cookies.refreshToken },
    }, 'sessions');
    assert.equal(current(mixed.body.data).sessionId, webRow.sessionId);
    for (const [device, row] of [[web, webRow], [phone, phoneRow]]) {
      const { sessionId, userId } = jwt.decode(device.cookies.refreshToken);
      assert.notEqual(row.sessionId, sessionId);
      const stored = await RefreshToken.findMatchingToken(device.cookies.refreshToken, userId);
      assert.equal(row.sessionId, String(stored._id));
      assert.equal(jwt.decode(device.cookies.accessToken).sid, row.sessionId);
    }
    assert.equal((await sessions(foreign)).length, 1);
    const phonePath = 'sessions/' + phoneRow.sessionId;
    assert.equal((await request(foreign, phonePath, 'DELETE')).status, 404);

    // Simulate a nearly idle session, then refresh both devices at once.
    await RefreshToken.updateOne({ _id: phoneRow.sessionId }, { expiresAt: new Date(Date.now() + 60_000) });
    const [webNext, phoneNext] = await Promise.all([rotate(web), rotate(phone)]);
    assert.equal(current(await sessions(webNext)).sessionId, webRow.sessionId);
    assert.equal(current(await sessions(phoneNext)).sessionId, phoneRow.sessionId);
    const replay = await request(phone, 'refresh-token', 'POST');
    assert.equal(replay.status, 401);
    assert.equal(replay.setCookies.length, 0);

    // The ID captured before rotation still targets the phone. Cached access
    // checks for the same user must not let either old phone token through.
    const revoked = await request(webNext, phonePath, 'DELETE');
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.data.currentSessionRevoked, false);
    assert.equal(revoked.setCookies.length, 0);
    await denied(phoneNext);
    await denied(phone);
    assert.equal((await sessions(webNext)).length, 1);
    const webRenewed = await rotate(webNext);
    const phoneAgain = await signIn(android);
    const replacement = await signIn(phoneAgain);
    await denied(phoneAgain);
    assert.equal((await sessions(webRenewed)).length, 2);

    // A workspace switch must keep the web device ID, invalidate its previous
    // workspace credentials and leave the phone in its original workspace.
    const branch = (await Company.collection.insertOne({ companyName: 'Branch', isSetupCompleted: true })).insertedId;
    const branchRole = await Role.create({ companyId: branch, key: 'operator', name: 'Operator' });
    const { userId } = jwt.decode(webRenewed.cookies.accessToken);
    await Membership.create({ userId, companyId: branch, roleId: branchRole._id });
    const switched = await request(webRenewed, 'switch-company', 'POST', { companyId: branch });
    assert.equal(switched.status, 200);
    const webLast = { ...chrome, cookies: switched.cookies };
    assert.equal(current(await sessions(webLast)).sessionId, webRow.sessionId);
    assert.equal((await request(webLast, 'checkAuth')).body.data.user.companyId, String(branch));
    assert.equal((await request(replacement, 'checkAuth')).body.data.user.companyId, String(companyId));
    await denied(webRenewed);
    assert.equal((await sessions(webLast)).length, 2);
    // A separate phone with identical IP/model but no shared cookie stays independent.
    const finalPhone = await signIn(android);
    assert.equal((await sessions(webLast)).length, 3);
    assert.equal((await request(replacement, 'logout', 'POST')).status, 200);
    await denied(replacement);
    assert.equal((await sessions(finalPhone)).length, 2);
    assert.equal((await request(webLast, 'logout-all', 'POST')).status, 200);
    await denied(webLast);
    await denied(finalPhone);
    assert.equal((await sessions(foreign)).length, 1);

    // A pre-upgrade seven-day refresh JWT keeps its original expiry until
    // a normal renewal moves the same device to the rolling 30-day window.
    const { sid, ...legacyClaims } = jwt.decode(foreign.cookies.accessToken);
    const legacyAccess = jwt.sign(legacyClaims, process.env.JWT_ACCESS_SECRET);
    const legacyRefresh = jwt.sign({
      userId: legacyClaims.userId, companyId, membershipId: legacyClaims.membershipId,
      membershipVersion: 0, tokenVersion: 0, type: 'refresh', sessionId: randomUUID(),
    }, process.env.JWT_REFRESH_SECRET, { expiresIn: '7d' });
    const original = jwt.decode(legacyRefresh);
    assert.equal(original.exp - original.iat, 7 * 86_400);
    const legacyRow = await RefreshToken.findById(sid);
    legacyRow.sessionId = original.sessionId;
    legacyRow.token = legacyRefresh;
    legacyRow.expiresAt = new Date(original.exp * 1000);
    await legacyRow.save();
    const legacy = { ...chrome, cookies: { accessToken: legacyAccess, refreshToken: legacyRefresh } };
    assert.equal((await request({ ...chrome, cookies: { accessToken: legacyAccess } }, 'checkAuth')).status, 200);
    const legacyList = await request(legacy, 'sessions');
    assert.equal(legacyList.status, 200);
    assert.equal(current(legacyList.body.data)?.sessionId, sid);
    assert.equal(Date.parse(current(legacyList.body.data).expiresAt), original.exp * 1000);
    const upgraded = await rotate(legacy);
    assert.equal(jwt.decode(upgraded.cookies.accessToken).sid, sid);
    const renewed = jwt.decode(upgraded.cookies.refreshToken);
    assert.equal(renewed.exp - renewed.iat, idleSeconds);
    const upgradedRow = current(await sessions(upgraded));
    assert.equal(upgradedRow.sessionId, sid);
    assert.equal(Date.parse(upgradedRow.expiresAt), renewed.exp * 1000);
    const self = await request(upgraded, 'sessions/' + sid, 'DELETE');
    assert.equal(self.status, 200);
    assert.equal(self.body.data.currentSessionRevoked, true);
    await denied(upgraded);

    const idle = await signIn(android);
    const idleId = current(await sessions(idle)).sessionId;
    await RefreshToken.updateOne({ _id: idleId }, { expiresAt: new Date(Date.now() - 1) });
    await denied(idle);

    await t.test('renewal limits follow a rotating session while unauthenticated attempts share an IP limit', async () => {
      const ip = '192.0.2.40';
      const browser = { ...chrome, ip };
      const mobile = { ...android, ip };
      let first = await signIn(browser);
      const second = await signIn(mobile);
      const firstId = current(await sessions(first)).sessionId;
      const secondId = current(await sessions(second)).sessionId;
      assert.notEqual(firstId, secondId);

      async function limited(device) {
        const res = await request(device, 'refresh-token', 'POST');
        assert.equal(res.status, 429);
        assert.ok(res.retryAfter >= 14 * 60 && res.retryAfter <= 15 * 60);
        assert.equal(res.setCookies.length, 0);
      }

      // A new signed token on every response must not reset the quota.
      for (let i = 0; i < 30; i++) first = await rotate(first);
      await limited(first);
      assert.equal(current(await sessions(first)).sessionId, firstId);

      // Missing and malformed cookies all count against the same network.
      for (let i = 0; i < 30; i++) {
        const client = i % 2 ? mobile : { ...browser, cookies: { refreshToken: 'invalid-' + i } };
        assert.equal((await request(client, 'refresh-token', 'POST')).status, 401);
      }
      await limited(browser);
      await limited({ ...mobile, cookies: { refreshToken: 'invalid' } });
      const renewed = await rotate({ ...second, cookies: { refreshToken: second.cookies.refreshToken } });
      assert.equal(current(await sessions(renewed)).sessionId, secondId);
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
