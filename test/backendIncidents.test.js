import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import mongoose from 'mongoose';
import Membership from '../models/Membership.js';
import OperationsAlert from '../models/OperationsAlert.js';
import RefreshToken from '../models/RefreshToken.js';
import Role from '../models/Role.js';
import User from '../models/User.js';
import { createReadinessHandler } from '../controllers/readinessController.js';
import { makeBackendHealthMiddleware } from '../middleware/backendHealthMiddleware.js';
import {
  backendAreaForPath, createBackendIncidentReporter, watchBackendDatabase,
} from '../services/backendIncidentService.js';
import { deliverOneOperationsAlert } from '../services/operationsAlertService.js';
import { sendOperationsPush } from '../services/mobilePushService.js';
import { canReceiveOperationsAlerts } from '../services/operationsAlertPermissions.js';
import { classifyBackendError } from '../utils/backendIncidentDetails.js';

const company = '65a35e119e9efe7d54dadb6c';
const foreign = '65a35e119e9efe7d54dadb6d';
const id = () => new mongoose.Types.ObjectId();

test('backend monitoring categorizes known API routes without reporting path or arbitrary errors', () => {
  assert.equal(backendAreaForPath('/api/inventory/roll-private-reference'), 'Inventory');
  assert.equal(backendAreaForPath('/auth/gateway/session'), 'Gateway');
  assert.equal(backendAreaForPath('/api/inventory-other'), null);
  assert.equal(backendAreaForPath('/api/mobile/push-device/test'), null);
  assert.equal(backendAreaForPath('/'), null);
  assert.equal(classifyBackendError({ name: 'MongooseServerSelectionError', message: 'mongo secret' }), 'database');
  assert.equal(classifyBackendError({ code: 'SOME_PRIVATE_DATABASE_CODE' }), 'server');
});

test('incident enqueue is async, rate-limited per workspace and area, and retries a temporary failure', async () => {
  const jobs = [];
  const outbox = [];
  const logs = [];
  let clock = Date.UTC(2026, 11, 13, 8);
  let fail = true;
  const report = createBackendIncidentReporter({
    enabled: () => true,
    now: () => clock,
    fallbackCompanyId: () => company,
    schedule: (run, delay) => jobs.push({ run, delay }),
    logger: (...entry) => logs.push(entry),
    queue: async event => {
      if (fail) { fail = false; throw new Error('private connection string'); }
      outbox.push(event);
    },
  });
  assert.equal(report({ area: 'Inventory', type: 'database', statusCode: 503, message: 'private customer information' }), true);
  assert.equal(report({ area: 'Inventory', companyId: company, type: 'stalled' }), false);
  assert.equal(report({ area: 'Untrusted input', companyId: company, type: 'server' }), false);
  assert.equal(report({ area: 'Inventory', companyId: 'wrong-tenant', type: 'server' }), false);
  assert.equal(report({ area: 'Inventory', companyId: foreign, type: 'server' }), true);
  assert.equal(outbox.length, 0);
  await jobs.shift().run();
  assert.equal(jobs[1].delay, 10_000);
  await jobs.shift().run();
  await jobs.shift().run();
  assert.deepEqual(outbox.map(event => event.companyId), [foreign, company]);
  assert.equal(outbox[1].source, 'backend');
  assert.match(outbox[1].body, /Inventory: Database connection error \(HTTP 503\)/);
  assert.match(outbox[1].body, /2026-12-13T08:00:00.000Z/);
  assert.match(outbox[1].body, /Incident ID: [a-f0-9-]{36}/);
  assert.doesNotMatch(JSON.stringify({ outbox, logs }), /private connection|private customer/);
  clock += 15 * 60_000;
  assert.equal(report({ area: 'Inventory', type: 'stalled' }), true);
  await jobs.shift().run();
  assert.notEqual(outbox[2].key, outbox[1].key);
});

test('5xx and stalled requests report safe workspace data; normal or canceled requests do not', () => {
  const observations = [];
  const timers = new Set();
  let clock = 0;
  const middleware = makeBackendHealthMiddleware({
    enabled: () => true,
    now: () => clock,
    report: detail => { observations.push(detail); return true; },
    watch: task => { const timer = { task }; timers.add(timer); return timer; },
    cancelWatch: timer => timers.delete(timer),
  });
  const simulate = (path, statusCode, failure) => {
    const req = { path, requestId: 'caller-token', headers: { authorization: 'private' } };
    const res = Object.assign(new EventEmitter(), { statusCode, locals: { backendFailureType: failure } });
    let continued = false;
    middleware(req, res, () => { continued = true; });
    req.user = { companyId: company };
    assert.equal(continued, true);
    return res;
  };
  simulate('/api/inventory/private-data', 200).emit('finish');
  simulate('/api/inventory/private-data', 409).emit('finish');
  simulate('/api/mobile/push-device/test', 503).emit('finish');
  const canceled = simulate('/api/inventory', 500);
  canceled.emit('close');
  assert.equal(timers.size, 0);
  simulate('/api/inventory/private-data', 503, 'database').emit('finish');
  const stuck = simulate('/api/item-master/private-data', 500);
  timers.values().next().value.task();
  stuck.emit('finish');
  const proxyTimedOut = simulate('/api/dispatch', 200);
  clock += 31_000;
  proxyTimedOut.emit('close');
  assert.equal(timers.size, 0);
  assert.deepEqual(observations.map(({ incidentId, ...event }) => event), [
    { area: 'Inventory', companyId: company, type: 'database', statusCode: 503 },
    { area: 'Item Master', companyId: company, type: 'stalled' },
    { area: 'Dispatch', companyId: company, type: 'stalled' },
  ]);
  assert.ok(observations.every(item => /^[a-f0-9-]{36}$/.test(item.incidentId)));
  assert.doesNotMatch(JSON.stringify(observations), /private|caller-token/);
});

test('database reconnect reports only material disruptions', () => {
  const connection = new EventEmitter();
  const reports = [];
  let tick = 0;
  watchBackendDatabase(connection, { report: value => reports.push(value), now: () => tick });
  connection.emit('connected');
  connection.emit('disconnected');
  tick = 9000;
  connection.emit('connected');
  connection.emit('disconnected');
  tick += 10_000;
  connection.emit('connected');
  connection.emit('connected');
  assert.deepEqual(reports, [{ area: 'Database', type: 'recovered' }]);
});

test('readiness shares a database ping, returns only generic output, and has a deadline', async () => {
  const response = () => ({
    set(name, value) { this[name] = value; return this; },
    status(value) { this.code = value; return this; },
    type(value) { this.mime = value; return this; },
    send(value) { this.body = value; return this; },
  });
  let dbConnected = true;
  let calls = 0;
  let clock = 0;
  const readyz = createReadinessHandler({ isConnected: () => dbConnected, now: () => clock,
    ping: async () => { calls += 1; return { ok: 1, host: 'private DB' }; } });
  const results = await Promise.all([readyz({}, response()), readyz({}, response())]);
  assert.equal(calls, 1);
  assert.ok(results.every(res => res.code === 200 && res.body === 'ready' && res['Cache-Control'] === 'no-store'));
  clock += 10;
  assert.equal((await readyz({}, response())).code, 200);
  assert.equal(calls, 1);
  dbConnected = false;
  const offline = await readyz({}, response());
  assert.equal(offline.code, 503);
  assert.equal(offline.body, 'not ready');
  const hang = createReadinessHandler({ isConnected: () => true, timeoutMs: 10,
    ping: async signal => {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      throw new Error('private error');
    } });
  const slow = await hang({}, response());
  assert.equal(slow.code, 503);
  assert.equal(slow.body, 'not ready');
});

test('standard operations permissions do not grant access to backend notifications', () => {
  assert.equal(canReceiveOperationsAlerts({ permissions: ['notifications:operations', 'notifications:full', 'inventory:read'] }, 'backend'), false);
  assert.equal(canReceiveOperationsAlerts({ isOwner: true }, 'backend'), true);
});

test('backend outbox emails and pushes only to opted-in owners or explicit same-tenant developers', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 30_000,
}, async () => {
  const companyId = id();
  const foreignCompany = id();
  const env = process.env.ERP_BACKEND_ALERT_DEVELOPER_USER_IDS;
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_backend_incidents_${id()}?replicaSet=orient_dispatch_test`, {
    serverSelectionTimeoutMS: 5000,
  });
  try {
    await OperationsAlert.init();
    const owner = await Role.create({ companyId, name: 'Owner', key: 'owner', isOwner: true });
    const staff = await Role.create({ companyId, name: 'Staff', key: 'staff', permissions: ['notifications:operations', 'inventory:read'] });
    const foreignRole = await Role.create({ companyId: foreignCompany, name: 'Foreign staff', key: 'staff' });
    async function user(email, role, sendEmail = true, sendMobile = true) {
      const { insertedId } = await User.collection.insertOne({ email, status: 'active', isVerified: true,
        preferences: { notifications: { emailUpdates: sendEmail } }, fullName: 'Fixture' });
      const membership = await Membership.create({ companyId: role.companyId, roleId: role._id, userId: insertedId });
      if (sendMobile) {
        const login = await RefreshToken.create({ companyId: role.companyId, membershipId: membership._id,
          userId: insertedId, token: `fixture-${insertedId}`, expiresAt: new Date(Date.now() + 60_000) });
        await mongoose.models.MobilePushDevice.create({ _id: `push-${email}`, companyId: role.companyId,
          userId: insertedId, loginId: login._id, operations: true, orderCard: true });
      }
      return insertedId;
    }
    await user('owner@example.test', owner);
    const developer = await user('developer@example.test', staff);
    await user('staff@example.test', staff);
    const optedOut = await user('disabled@example.test', staff, false, false);
    const outsider = await user('foreign@example.test', foreignRole);
    process.env.ERP_BACKEND_ALERT_DEVELOPER_USER_IDS = `${developer}, ${optedOut}, ${outsider}`;

    const jobs = [];
    const report = createBackendIncidentReporter({ enabled: () => true, schedule: job => jobs.push(job), logger: () => {} });
    assert.equal(report({ area: 'Inventory', companyId, type: 'server', statusCode: 500 }), true);
    await jobs.shift()();
    const savedAlerts = await OperationsAlert.find({ companyId, source: 'backend' }).lean();
    assert.deepEqual(savedAlerts.map(event => event.channel).sort(), ['email', 'push']);

    const messages = [];
    assert.equal(await deliverOneOperationsAlert({ channels: ['email'], sendEmail: async mail => { messages.push(mail); } }), true);
    assert.deepEqual(messages.map(mail => mail.to).sort(), ['developer@example.test', 'owner@example.test']);
    for (const mail of messages) assert.match(mail.html, /Inventory: Server error \(HTTP 500\)/);

    const pushes = [];
    const pushed = await sendOperationsPush(savedAlerts.find(event => event.channel === 'push'), async push => { pushes.push(push); });
    assert.deepEqual(pushed, { sent: 2, retry: false });
    assert.deepEqual(pushes.map(push => push.token).sort(), ['push-developer@example.test', 'push-owner@example.test']);
    for (const push of pushes) assert.match(push.data.body, /Inventory: Server error \(HTTP 500\)/);
  } finally {
    if (env === undefined) delete process.env.ERP_BACKEND_ALERT_DEVELOPER_USER_IDS;
    else process.env.ERP_BACKEND_ALERT_DEVELOPER_USER_IDS = env;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
