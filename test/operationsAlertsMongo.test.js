import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mongoose from 'mongoose';
import Membership from '../models/Membership.js';
import OperationsAlert from '../models/OperationsAlert.js';
import Role from '../models/Role.js';
import User from '../models/User.js';
import { ensureCompanyRoles, resolveAccessContext } from '../services/accessControlService.js';
import { deliverOneOperationsAlert, queueOperationsAlert } from '../services/operationsAlertService.js';

const id = () => new mongoose.Types.ObjectId();
const mongo = database => `mongodb://127.0.0.1:28149/${database}?replicaSet=orient_dispatch_test`;
const mongoOptions = { skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 30000 };

test('operations alerts deduplicate across runs and isolate email and push delivery', mongoOptions, async () => {
  await mongoose.connect(mongo(`orient_test_notifications_${id()}`), { serverSelectionTimeoutMS: 5000 });
  try {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const companyId = id();
    const otherCompany = id();
    const roles = await ensureCompanyRoles(companyId);
    assert.deepEqual(roles.map(role => role.key), ['owner']);
    const role = await Role.create({ companyId, key: 'supervisor', name: 'Supervisor',
      permissions: ['notifications:operations', 'inventory:receipt'] });
    const noGrant = await Role.create({ companyId, key: 'observer', name: 'Observer',
      permissions: ['inventory:receipt'] });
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
