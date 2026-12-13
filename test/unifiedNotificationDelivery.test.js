import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import User from '../models/User.js';
import Membership from '../models/Membership.js';
import Role from '../models/Role.js';
import RefreshToken from '../models/RefreshToken.js';
import DispatchOrder from '../models/DispatchOrder.js';
import SalesOrder from '../models/SalesOrder.js';
import { deliverOrderNotification, mobilePushSettings, queueMobileAlert } from '../services/mobilePushService.js';

test('unified alerts respect current role, recipient assignment, company and email opt-out', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 30000,
}, async () => {
  const id = () => new mongoose.Types.ObjectId();
  const oldProject = process.env.ERP_FCM_PROJECT_ID;
  const oldEmail = process.env.ERP_OPERATION_NOTIFICATIONS_ENABLED;
  const companyId = id();
  const external = id();
  process.env.ERP_FCM_PROJECT_ID = 'local-push-fixture';
  process.env.ERP_OPERATION_NOTIFICATIONS_ENABLED = 'true';
  await mongoose.connect(`mongodb://127.0.0.1:28149/notification_fixture_${id()}?replicaSet=orient_dispatch_test`, {
    serverSelectionTimeoutMS: 5000,
  });
  try {
    const eventModel = mongoose.model('MobilePushEvent');
    await Promise.all([eventModel.init(), mongoose.model('MobilePushDevice').init(), RefreshToken.init(), Role.init(), User.init(), Membership.init()]);
    async function member(name, permissions, { company = companyId, email = true } = {}) {
      const roleId = id();
      const userId = id();
      const membershipId = id();
      const token = `test-installation-token-${name}`;
      const refresh = `refresh-${name}`;
      await Role.collection.insertOne({ _id: roleId, companyId: company, key: name, status: 'active', permissions });
      await User.collection.insertOne({ _id: userId, email: `${name}@example.test`, fullName: name,
        status: 'active', isVerified: true, preferences: { notifications: { emailUpdates: email } } });
      await Membership.collection.insertOne({ _id: membershipId, companyId: company, roleId, userId, status: 'active' });
      await RefreshToken.create({ companyId: company, userId, membershipId, token: refresh, expiresAt: new Date(Date.now() + 60000) });
      const actor = { userId, companyId: company, membershipId, tokenVersion: 0, permissions };
      await mobilePushSettings(actor, refresh, { token, mobileEnabled: true, orderCard: true, platform: 'android' });
      return { actor, token, roleId, refresh };
    }
    const office = await member('office', ['salesorders:manage']);
    const submitter = await member('submitter', ['salesorders:submit']);
    const dispatcher = await member('assigned', ['dispatch:execute'], { email: false });
    await member('unassigned', ['dispatch:execute']);
    await member('external', ['salesorders:manage'], { company: external });
    const revoked = await member('revoked', ['salesorders:manage']);
    await Role.updateOne({ _id: revoked.roleId }, { $set: { permissions: [] } });
    const status = await mobilePushSettings(submitter.actor, submitter.refresh, undefined, { unified: true });
    assert.equal(status.mobileEnabled, true);
    assert.equal(status.sales, false, 'submit does not grant office sales review');
    const sales = { _id: id(), companyId, createdBy: submitter.actor.userId, cancelledAt: null, dispatchOrderId: null };
    const dispatch = { _id: id(), companyId, assignedTo: dispatcher.actor.userId, status: 'ASSIGNED' };
    await SalesOrder.collection.insertOne(sales);
    await DispatchOrder.collection.insertOne(dispatch);
    await queueMobileAlert('sales', sales);
    await queueMobileAlert('sales', sales);
    await queueMobileAlert('dispatch', dispatch);
    assert.equal(await eventModel.countDocuments({ companyId }), 6, 'one job per event audience and channel');

    const deliver = async (kind, channel) => {
      const delivered = [];
      const event = await eventModel.findOne({ companyId, kind, channel }).lean();
      await deliverOrderNotification(event, {
        sendEmail: async ({ to }) => delivered.push(to),
        sendPush: async ({ token }) => delivered.push(token),
      });
      return delivered;
    };
    assert.deepEqual(await deliver('sales', 'push'), [office.token]);
    assert.deepEqual(await deliver('sales', 'email'), ['office@example.test']);
    assert.deepEqual(await deliver('sales', 'email'), [], 'retry does not re-email previously delivered recipients');
    assert.deepEqual(await deliver('sales-submitted', 'push'), [submitter.token]);
    assert.deepEqual(await deliver('sales-submitted', 'email'), ['submitter@example.test']);
    assert.deepEqual(await deliver('dispatch', 'push'), [dispatcher.token]);
    assert.deepEqual(await deliver('dispatch', 'email'), [], 'email opt-out does not affect mobile push');
    await mobilePushSettings(dispatcher.actor, dispatcher.refresh, null);
    assert.deepEqual(await deliver('dispatch', 'push'), []);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    if (oldProject === undefined) delete process.env.ERP_FCM_PROJECT_ID;
    else process.env.ERP_FCM_PROJECT_ID = oldProject;
    if (oldEmail === undefined) delete process.env.ERP_OPERATION_NOTIFICATIONS_ENABLED;
    else process.env.ERP_OPERATION_NOTIFICATIONS_ENABLED = oldEmail;
  }
});
