import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mongoose from 'mongoose';
import Membership from '../models/Membership.js';
import ItemMaster from '../models/ItemMaster.js';
import OperationsAlert from '../models/OperationsAlert.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import RefreshToken from '../models/RefreshToken.js';
import Role from '../models/Role.js';
import User from '../models/User.js';
import { ensureCompanyRoles, resolveAccessContext } from '../services/accessControlService.js';
import {
  deliverOneOperationsAlert, queueOperationsAlert, queuePendingGatewayBomAlerts, queuePendingGatewayPackingChoiceAlerts,
} from '../services/operationsAlertService.js';
import { sendOperationsPush } from '../services/mobilePushService.js';
import { queueBoardWorkAlert } from '../services/boardNotifications.js';

const id = () => new mongoose.Types.ObjectId();
const mongo = database => `mongodb://127.0.0.1:28149/${database}?replicaSet=orient_dispatch_test`;
const mongoOptions = { skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 30000 };

test('Board alerts follow current company roles and publish stage-specific mobile routes', mongoOptions, async () => {
  await mongoose.connect(mongo(`orient_test_board_alerts_${id()}`), { serverSelectionTimeoutMS: 5000 });
  try {
    const companyId = id();
    const receive = 'board:notifications:receive';
    const draw = [receive, 'board:drawing:read', 'board:drawing:update'];
    const pack = [receive, 'board:packing:read', 'board:packing:update'];
    const addRecipient = async (name, permissions, { company = companyId, platform = 'android',
      phone = true, orderCard = true, emailUpdates = true } = {}) => {
      const role = await Role.create({ companyId: company, key: name, name, permissions });
      const { insertedId: userId } = await User.collection.insertOne({ companyId: company, status: 'active',
        isVerified: true, email: `${name}@example.test`, preferences: { notifications: { emailUpdates } } });
      const membership = await Membership.create({ companyId: company, userId, roleId: role._id });
      const login = await RefreshToken.create({ companyId: company, userId, membershipId: membership._id,
        token: name, expiresAt: new Date(Date.now() + 60_000) });
      if (phone) await mongoose.model('MobilePushDevice').create({ _id: name, companyId: company, userId,
        loginId: login._id, mobileEnabled: true, orderCard, platform });
      return role;
    };
    await addRecipient('manager', [receive, 'board:notifications:manager', 'board:orders:read', 'board:plans:read'],
      { orderCard: false, platform: 'ios' });
    await addRecipient('planner', [receive, 'board:orders:read', 'board:plans:create']);
    await addRecipient('drawer', draw, { emailUpdates: false });
    await addRecipient('packer', pack);
    const revoked = await addRecipient('revoked', draw);
    await addRecipient('other-company-drawer', draw, { company: id() });
    await addRecipient('draw-email-only', draw, { phone: false });

    const push = [];
    const email = [];
    const simulate = async (stage, phones, emails, route = stage) => {
      push.length = email.length = 0;
      await queueBoardWorkAlert(companyId, stage, id(), 'REF-101', 12);
      await deliverOneOperationsAlert({ channels: ['push'], sendPush: event =>
        sendOperationsPush(event, async message => { push.push(message); }) });
      await deliverOneOperationsAlert({ channels: ['email'], sendEmail: async message => { email.push(message); } });
      assert.deepEqual(push.map(message => message.token).sort(), phones);
      assert.deepEqual(email.map(message => message.to).sort(), emails.map(name => `${name}@example.test`));
      for (const message of push) {
        assert.deepEqual([message.data.kind, message.data.companyId, message.data.boardStage],
          ['board-work', String(companyId), route]);
        assert.match(message.apns.payload.aps.alert.body, /REF-101 · 12 boards/);
        if (message.token === 'manager') assert.match(message.notification.body, /REF-101/);
        else {
          assert.equal(message.notification, undefined);
          assert.equal(message.data.format, 'erp-order-card-v1');
          assert.match(message.data.body, /REF-101/);
        }
      }
    };
    await simulate('orders', ['manager'], ['manager']);
    await Role.updateOne({ _id: revoked._id }, { $set: { permissions: [receive, 'board:drawing:read'] } });
    await simulate('drawing_planned', ['drawer'], ['draw-email-only'], 'drawing');
    await simulate('drawing', ['drawer'], ['draw-email-only']);
    await simulate('packing', ['packer'], ['packer']);
    await simulate('packed', ['manager'], ['manager']);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

test('operations alerts deduplicate across runs and isolate email and push delivery', mongoOptions, async () => {
  await mongoose.connect(mongo(`orient_test_notifications_${id()}`), { serverSelectionTimeoutMS: 5000 });
  try {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const companyId = id();
    const otherCompany = id();
    const roles = await ensureCompanyRoles(companyId);
    assert.deepEqual(roles.map(role => role.key), ['owner']);
    const role = await Role.create({ companyId, key: 'supervisor', name: 'Supervisor',
      permissions: ['notifications:operations', 'gateway:read'] });
    const noGrant = await Role.create({ companyId, key: 'observer', name: 'Observer',
      permissions: ['notifications:operations', 'inventory:receipt'] });
    const user = async (email, roleId, override = {}) => {
      const userId = (await User.collection.insertOne({ companyId, role: 'supervisor', status: 'active',
        fullName: 'Fixture', isVerified: true, email, ...override })).insertedId;
      if (roleId) await Membership.create({ userId, companyId, roleId });
      return userId;
    };
    const eligible = await user('eligible@example.test', role._id);
    await user('observer@example.test', noGrant._id);
    await user('opted-out@example.test', role._id, { preferences: { notifications: { emailUpdates: false } } });
    await user('foreign@example.test', null);
    const foreignId = (await User.findOne({ email: 'foreign@example.test' }).select('_id').lean())._id;
    await Membership.create({ userId: foreignId, companyId: otherCompany, roleId: role._id });
    assert.deepEqual((await resolveAccessContext({ userId: eligible, companyId })).permissions, role.permissions);

    const payload = { key: 'review:test', companyId, source: 'gateway', title: 'Review', body: 'Check <gateway>.' };
    await queueOperationsAlert(payload);
    await queueOperationsAlert(payload);
    assert.equal(await OperationsAlert.countDocuments({ companyId }), 2);
    const push = [];
    const sent = [];
    await deliverOneOperationsAlert({ channels: ['push'], sendPush: async event => {
      push.push(event._id);
      return { retry: false };
    } });
    await deliverOneOperationsAlert({ channels: ['email'], sendEmail: async () => { throw new Error('fixture'); } });
    const retrying = await OperationsAlert.findOne({ companyId, channel: 'email' }).lean();
    assert.equal(retrying.attempts, 1);
    assert.ok(retrying.nextAttemptAt > new Date());
    assert.equal(await deliverOneOperationsAlert({ channels: ['push'] }), false);
    await OperationsAlert.updateOne({ _id: retrying._id }, { $set: { nextAttemptAt: new Date(0) } });
    await deliverOneOperationsAlert({ channels: ['email'], sendEmail: async mail => { sent.push(mail); } });
    assert.equal(push.length, 1);
    assert.deepEqual(sent.map(mail => mail.to), ['eligible@example.test']);
    assert.match(sent[0].html, /&lt;gateway&gt;/);
    await Role.updateOne({ _id: role._id }, { $set: { permissions: [] } });
    assert.deepEqual((await resolveAccessContext({ userId: eligible, companyId })).permissions, []);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

test('BOM and packing alerts reach the owner, and gateway review reaches eligible phones across retries', mongoOptions, async () => {
  await mongoose.connect(mongo(`orient_test_gateway_bom_alerts_${id()}`), { serverSelectionTimeoutMS: 5000 });
  try {
    const companyId = id();
    const itemId = id();
    const owner = (await ensureCompanyRoles(companyId))[0];
    const operator = await Role.create({ companyId, key: 'operator', name: 'Operator',
      permissions: ['notifications:operations', 'gateway:read', 'bom:read'] });
    const store = await Role.create({ companyId, key: 'store', name: 'Store',
      permissions: ['notifications:operations', 'inventory:full'] });
    const foreignOwner = (await ensureCompanyRoles(id()))[0];
    async function addPhone(role, name, platform) {
      const { insertedId: userId } = await User.collection.insertOne({
        companyId: role.companyId, email: `${name}@example.test`, status: 'active', isVerified: true,
      });
      const membership = await Membership.create({ companyId: role.companyId, userId, roleId: role._id });
      const login = await RefreshToken.create({ companyId: role.companyId, userId, membershipId: membership._id,
        token: name, expiresAt: new Date(Date.now() + 60000) });
      await mongoose.model('MobilePushDevice').create({ _id: name, companyId: role.companyId, userId,
        loginId: login._id, mobileEnabled: true, orderCard: true, platform });
    }
    await addPhone(owner, 'owner', 'ios');
    await addPhone(operator, 'operator', 'android');
    await addPhone(store, 'store', 'android');
    await addPhone(foreignOwner, 'foreign-owner');
    await ItemMaster.collection.insertOne({ _id: itemId, companyId, sku: 'TEST-BLANKET' });
    const roll = (recordId, at) => ({ companyId, itemId, gatewayId: 'test', scaleNo: 1,
      recordId, bomAlertPending: true, at: new Date(at) });
    await ProductionBlanketRoll.collection.insertMany([
      roll('a', '2026-11-24T23:00:00Z'), roll('b', '2026-11-25T02:00:00Z'),
    ]);
    await queuePendingGatewayBomAlerts();
    assert.equal(await ProductionBlanketRoll.countDocuments({ bomAlertPending: true }), 0);
    const queued = await OperationsAlert.find({ companyId }).lean();
    assert.equal(queued.length, 1);
    assert.equal(queued[0].channel, 'push');
    assert.match(queued[0].body, /TEST-BLANKET.*no active BOM.*2026-11-25/);
    const sends = [];
    const sendPush = event => sendOperationsPush(event, async message => { sends.push(message); });
    await deliverOneOperationsAlert({ channels: ['push'], sendPush });
    assert.deepEqual(sends.map(message => message.token), ['owner']);
    assert.deepEqual(sends[0].apns.payload.aps.alert, { title: queued[0].title, body: queued[0].body });
    assert.equal(sends[0].apns.headers['apns-push-type'], 'alert');
    assert.equal(sends[0].apns.headers['apns-priority'], '10');
    assert.equal(sends[0].apns.payload.aps.sound, 'default');

    const mismatch = (recordId, code, capacity) => ({
      companyId, itemId, gatewayId: 'test', scaleNo: 1, recordId, at: new Date('2026-11-25T04:00:00Z'),
      packingChoiceAlertPending: true, packingChoiceCode: code, unitsPerPack: capacity, inventoryPosted: true,
    });
    await ProductionBlanketRoll.collection.insertMany([
      mismatch('box-a', 101, 2), mismatch('box-b', 101, 2), mismatch('box-c', 101, 3), mismatch('incomplete', 102, null),
    ]);
    await queuePendingGatewayPackingChoiceAlerts();
    const packingAlerts = await OperationsAlert.find({ companyId, source: 'packing' }).lean();
    assert.equal(packingAlerts.length, 3);
    assert.ok(packingAlerts.every(row => row.channel === 'push' && row.body.includes('TEST-BLANKET posted with its BOM packaging')));
    assert.ok(packingAlerts.some(row => row.body.includes('HMI code 101 and units per pack 2')));
    assert.ok(packingAlerts.some(row => row.body.includes('HMI code 101 and units per pack 3')));
    assert.ok(packingAlerts.some(row => row.body.includes('HMI code 102 and units per pack (missing)')));
    assert.equal(await ProductionBlanketRoll.countDocuments({ packingChoiceAlertPending: true }), 0);
    const packingSends = [];
    const sendPacking = event => sendOperationsPush(event, async message => {
      assert.equal(message.data.body, event.body);
      packingSends.push([message.token, event._id]);
    });
    for (let index = 0; index < packingAlerts.length; index++) {
      assert.equal(await deliverOneOperationsAlert({ channels: ['push'], sendPush: sendPacking }), true);
    }
    assert.deepEqual(packingSends.map(([token]) => token), ['owner', 'owner', 'owner']);
    assert.equal(new Set(packingSends.map(([, alertId]) => alertId)).size, 3);
    await ProductionBlanketRoll.collection.insertOne(mismatch('box-d', 101, 2));
    await queuePendingGatewayPackingChoiceAlerts();
    assert.equal(await deliverOneOperationsAlert({ channels: ['push'], sendPush: sendPacking }), false);
    await OperationsAlert.updateOne({ _id: packingAlerts[0]._id }, { $set: { nextAttemptAt: new Date(0) } });
    await deliverOneOperationsAlert({ channels: ['push'], sendPush: sendPacking });
    assert.equal(packingSends.length, 3);
    await ProductionBlanketRoll.collection.insertOne(roll('c', '2026-11-25T03:00:00Z'));
    await queuePendingGatewayBomAlerts();
    assert.equal(await deliverOneOperationsAlert({ channels: ['push'], sendPush }), false);
    await OperationsAlert.updateOne({ _id: queued[0]._id }, { $set: { nextAttemptAt: new Date(0) } });
    await deliverOneOperationsAlert({ channels: ['push'], sendPush });
    assert.equal(sends.length, 1);

    await queueOperationsAlert({ key: 'unmapped', companyId, source: 'gateway', channels: ['push'],
      title: 'Gateway inventory needs review', body: 'A weighing needs review.' });
    const gateway = await OperationsAlert.findOne({ companyId, source: 'gateway' }).lean();
    const messages = [];
    const deliverGateway = event => sendOperationsPush(event, async message => {
      if (event.attempts === 1 && message.token === 'operator') throw new Error('temporary failure');
      messages.push(message);
    });
    await deliverOneOperationsAlert({ channels: ['push'], sendPush: deliverGateway });
    assert.deepEqual(messages.map(message => message.token), ['owner']);
    assert.deepEqual(messages[0].apns.payload.aps.alert, { title: gateway.title,
      body: 'Open Gateway Recovery to see the records that need attention.' });
    await OperationsAlert.updateOne({ _id: gateway._id }, { $set: { nextAttemptAt: new Date(0) } });
    await deliverOneOperationsAlert({ channels: ['push'], sendPush: deliverGateway });
    assert.deepEqual(messages.map(message => message.token), ['owner', 'operator']);
    assert.equal(messages[1].android.priority, 'HIGH');
    assert.equal(messages[1].data.format, 'erp-order-card-v1');
    assert.equal(messages[1].data.title, gateway.title);
    assert.equal(messages[1].notification, undefined);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

test('reset rejects a remote URL without connecting', () => {
  const run = spawnSync(process.execPath, ['scripts/resetTestingData.js'], {
    env: { ...process.env, MONGO_RESET_URI: 'mongodb+srv://example.invalid/erp' }, encoding: 'utf8',
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Production and .env URLs are not allowed/);
});

test('local reset previews, backs up and clears operational records but preserves roles', mongoOptions, async () => {
  const database = `orient_reset_fixture_${id()}`;
  const uri = mongo(database);
  const archive = join(mkdtempSync(join(tmpdir(), 'orient-reset-test-')), 'fixture.archive.gz');
  const invoke = (...args) => spawnSync(process.execPath, ['scripts/resetTestingData.js', ...args], {
    env: { ...process.env, MONGO_RESET_URI: uri }, encoding: 'utf8', timeout: 15000,
  });
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
  try {
    const db = mongoose.connection.db;
    for (const collection of ['itemmasters', 'inventorylots', 'productionblanketrolls', 'salesorders', 'roles', 'users']) {
      await db.collection(collection).insertOne({ fixture: true });
    }
    const preview = invoke();
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).recordsToDelete.itemmasters, 1);
    assert.equal(await db.collection('itemmasters').countDocuments(), 1);
    assert.equal(invoke('--apply', '--confirm=wrong', `--backup=${archive}`).status, 1);
    const applied = invoke('--apply', `--confirm=${database}`, `--backup=${archive}`);
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(JSON.parse(applied.stdout).deleted.inventorylots, 1);
    assert.ok(statSync(archive).size > 0);
    assert.equal(await db.collection('salesorders').countDocuments(), 0);
    assert.equal(await db.collection('productionblanketrolls').countDocuments(), 0);
    assert.equal(await db.collection('roles').countDocuments(), 1);
    assert.equal(await db.collection('users').countDocuments(), 1);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
