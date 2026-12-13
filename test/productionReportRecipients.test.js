import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import Membership from '../models/Membership.js';
import OperationsAlert from '../models/OperationsAlert.js';
import ProductionOrder from '../models/ProductionOrder.js';
import RefreshToken from '../models/RefreshToken.js';
import Role from '../models/Role.js';
import User from '../models/User.js';
import { deliverOneOperationsAlert } from '../services/operationsAlertService.js';
import { mobilePushSettings, productionReportPushPayload, sendOperationsPush } from '../services/mobilePushService.js';
import { fetchAndSendReport } from '../services/productionReportService.js';
import { getProductionReportSettings, saveProductionReportSettings } from '../services/productionReportRecipients.js';
import productionRoutes from '../routes/productionRoutes.js';

const id = () => new mongoose.Types.ObjectId();

test('report recipient route requires management permission, not ordinary production access', () => {
  for (const method of ['get', 'put']) {
    const route = productionRoutes.stack.find(layer => layer.route?.path === '/report-recipients' && layer.route.methods[method]).route;
    const guard = route.stack[0].handle;
    function status(user) {
      let code = null;
      guard({ user }, { status(value) { code = value; return this; }, json() {} }, () => { code = 200; });
      return code;
    }
    assert.equal(status({ permissions: ['production:read'] }), 403);
    assert.equal(status({ permissions: ['notifications:production:manage'] }), 200);
    assert.equal(status({ isOwner: true }), 200);
  }
});

test('production mobile notifications contain a report link but no production data', () => {
  const companyId = id();
  const event = { _id: 'report-x', companyId, reportShift: 'NIGHT', reportDate: '2026-12-13', body: 'secret output' };
  const card = productionReportPushPayload(event, { _id: 'fake-android', platform: 'android' }, 600);
  assert.equal(card.data.format, 'erp-order-card-v1');
  assert.equal(card.data.companyId, String(companyId));
  assert.equal(card.data.reportDate, '2026-12-13');
  assert.equal(card.data.reportShift, 'NIGHT');
  assert.ok(!JSON.stringify(card).includes(event.body));
  const ios = productionReportPushPayload(event, { _id: 'fake-ios', platform: 'ios' }, 600);
  assert.equal(ios.notification.title, 'Production report ready');
  assert.equal(ios.apns.headers['apns-push-type'], 'alert');
  assert.equal(ios.data.reportDate, card.data.reportDate);
  assert.ok(!JSON.stringify(ios).includes(event.body));
});

test('scheduled reports target selected members only, survive retry, and recheck membership', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 30000,
}, async () => {
  const db = `orient_test_report_recipients_${id()}`;
  await mongoose.connect(`mongodb://127.0.0.1:28149/${db}?replicaSet=orient_dispatch_test`, { serverSelectionTimeoutMS: 5000 });
  const priorProject = process.env.ERP_FCM_PROJECT_ID;
  process.env.ERP_FCM_PROJECT_ID = 'fixture-report-project';
  try {
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const companyId = id();
    const otherCompanyId = id();
    async function person(name, { company = companyId, permissions = ['production:read'], settings } = {}) {
      const role = await Role.create({ companyId: company, status: 'active', key: name, name, permissions });
      const userId = (await User.collection.insertOne({ fullName: name, email: `${name}@example.test`,
        status: 'active', isVerified: true, preferences: settings })).insertedId;
      const member = await Membership.create({ companyId: company, userId, roleId: role._id });
      return { companyId: company, tokenVersion: 0, userId, membershipId: member._id, permissions };
    }
    const selected = await person('selected');
    const noEmail = await person('no-email', { settings: { notifications: { emailUpdates: false } } });
    const unselected = await person('unselected');
    const removed = await person('removed');
    const foreign = await person('foreign', { company: otherCompanyId });
    const noPermission = await person('no-production', { permissions: ['notifications:operations'] });
    const [a, b, c, d] = [selected, noEmail, unselected, removed].map(user => String(user.userId));
    const options = await getProductionReportSettings(companyId);
    assert.deepEqual(new Set(options.recipients.map(row => row.id)), new Set([a, b, c, d]));
    assert.equal(options.recipients.find(row => row.id === b).emailEnabled, false);
    for (const invalid of [foreign, noPermission]) await assert.rejects(saveProductionReportSettings(companyId, selected.userId, [String(invalid.userId)]), { statusCode: 422 });
    assert.equal((await fetchAndSendReport('NIGHT', companyId)).skipped, true);
    await saveProductionReportSettings(companyId, selected.userId, [a, a, b, d]);
    const register = async (actor, name, platform) => {
      const token = `fixture-device-${name}-abcdefghij`;
      const refresh = `fixture-refresh-${name}`;
      const { companyId, userId, membershipId } = actor;
      await RefreshToken.create({ companyId, userId, membershipId, token: refresh, expiresAt: new Date(Date.now() + 60_000) });
      await mobilePushSettings(actor, refresh, { token, sales: false, dispatch: false, productionReports: true, platform });
      return token;
    };
    const android = await register(selected, 'selected', 'android');
    const ios = await register(noEmail, 'no-email', 'ios');
    await register(unselected, 'unselected', 'android');
    await register(removed, 'removed', 'android');
    await register(foreign, 'foreign', 'android');
    await ProductionOrder.collection.insertOne({ companyId, orderNo: 'FIXTURE-001', status: 'COMPLETED',
      actualOutputQuantity: 1, createdAt: new Date('2026-12-13T01:00:00Z') });
    const scheduled = { scheduled: true, date: '2026-12-13' };
    await fetchAndSendReport('NIGHT', companyId, scheduled);
    await fetchAndSendReport('NIGHT', companyId, scheduled);
    assert.equal(await OperationsAlert.countDocuments({ companyId }), 2);
    await saveProductionReportSettings(companyId, selected.userId, [a, b, c]);
    const mail = [];
    await deliverOneOperationsAlert({ channels: ['email'], sendEmail: async message => mail.push(message) });
    assert.deepEqual(mail.map(message => message.to), ['selected@example.test']);
    const attempted = [];
    await deliverOneOperationsAlert({ channels: ['push'], sendPush: event => sendOperationsPush(event, async message => {
      attempted.push(message.token);
      if (message.token === ios) throw new Error('provider temporarily unavailable');
      assert.equal(message.data.reportDate, '2026-12-13');
    }) });
    assert.deepEqual(new Set(attempted), new Set([android, ios]));
    await OperationsAlert.updateOne({ companyId, source: 'production', channel: 'push' }, { $set: { nextAttemptAt: new Date(0) } });
    const retried = [];
    await deliverOneOperationsAlert({ channels: ['push'], sendPush: event => sendOperationsPush(event, async message => retried.push(message.token)) });
    assert.deepEqual(retried, [ios]);
    await Membership.updateOne({ _id: selected.membershipId }, { status: 'suspended' });
    await fetchAndSendReport('NIGHT', companyId, { date: '2026-12-13' });
    const latest = await OperationsAlert.findOne({ companyId, channel: 'email', nextAttemptAt: { $ne: null } }).lean();
    assert.deepEqual(new Set(latest.recipientIds.map(String)), new Set([b, c]));
  } finally {
    if (priorProject === undefined) delete process.env.ERP_FCM_PROJECT_ID;
    else process.env.ERP_FCM_PROJECT_ID = priorProject;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
