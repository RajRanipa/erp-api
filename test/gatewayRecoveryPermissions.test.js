import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { ALL_PERMISSION_KEYS } from '../config/permissionCatalog.js';
import { getGatewayInventoryRecovery } from '../controllers/inventoryController.js';
import Campaign from '../models/Campaign.js';
import ItemMaster from '../models/ItemMaster.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import Role from '../models/Role.js';
import inventoryRoutes from '../routes/inventoryRoutes.js';
import { syncPermissionCatalog } from '../services/accessControlService.js';

function authorize(method, path, permissions, isOwner = false) {
  const layer = inventoryRoutes.stack.find(({ route }) => route?.methods[method] && route.path === path);
  assert.ok(layer, `${method} ${path} must be registered`);
  const res = { status: code => ({ json: () => code }) };
  return layer.route.stack[0].handle({ user: { permissions, isOwner } }, res, () => 200);
}

test('Gateway Recovery separates viewing from replay and from manual inventory receipts', () => {
  const read = 'gateway:read';
  const replay = 'gateway:replay';
  assert.ok(ALL_PERMISSION_KEYS.includes(read));
  assert.ok(ALL_PERMISSION_KEYS.includes(replay));
  for (const [permissions, viewStatus, replayStatus] of [
    [[], 403, 403],
    [['inventory:receipt'], 403, 403],
    [['inventory:full'], 403, 403],
    [[read], 200, 403],
    [[read, 'inventory:receipt'], 200, 403],
    [[replay], 403, 403],
    [[read, replay], 200, 200],
  ]) {
    assert.equal(authorize('get', '/gateway-recovery', permissions), viewStatus);
    assert.equal(authorize('post', '/gateway-recovery/replay', permissions), replayStatus);
  }
  assert.equal(authorize('get', '/gateway-recovery', [], true), 200);
  assert.equal(authorize('post', '/gateway-recovery/replay', [], true), 200);
  for (const [method, path] of [['get', '/receipt-context'], ['post', '/receipts']]) {
    assert.equal(authorize(method, path, [read, replay]), 403);
    assert.equal(authorize(method, path, ['inventory:receipt']), 200);
  }
});

test('gateway campaign choices are limited to authorized users and their running campaign', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
}, async () => {
  const id = () => new mongoose.Types.ObjectId();
  const companyId = id();
  const otherCompany = id();
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_gateway_access_${companyId}?replicaSet=orient_dispatch_test`,
    { serverSelectionTimeoutMS: 5000 });
  try {
    const role = await Role.create({ companyId, key: 'store', name: 'Store', permissions: ['inventory:full'] });
    await syncPermissionCatalog();
    assert.deepEqual((await Role.findById(role._id).lean()).permissions, ['inventory:full']);

    const current = { _id: id(), name: 'Running' };
    const foreign = id();
    await Campaign.collection.insertMany([
      { ...current, companyId, status: 'RUNNING', remarks: 'Private' },
      { companyId, name: 'Old', status: 'COMPLETED' },
      { _id: foreign, companyId: otherCompany, name: 'Other', status: 'RUNNING' },
    ]);
    const itemId = id();
    await ItemMaster.collection.insertOne({ _id: itemId, companyId: otherCompany, sku: 'OTHER' });
    await ProductionBlanketRoll.collection.insertMany([
      { companyId, inventoryPosted: false, recordId: 'local', campaign: foreign, itemId },
      { companyId: otherCompany, inventoryPosted: false, recordId: 'foreign' },
    ]);
    const load = async (permissions, isOwner = false) => {
      const res = {
        status(status) { assert.equal(status, 200); return this; },
        set(header, value) { assert.equal(header, 'Cache-Control'); assert.match(value, /no-store/); },
        json(body) { return body.data; },
      };
      return getGatewayInventoryRecovery({
        user: { companyId, permissions, isOwner },
        query: { includeCampaigns: 'true', companyId: String(otherCompany) },
      }, res);
    };
    const readOnly = await load(['gateway:read']);
    assert.equal(readOnly.total, 1);
    assert.equal(readOnly.records[0].recordId, 'local');
    assert.equal(readOnly.records[0].requiresCampaign, true);
    assert.equal(readOnly.records[0].itemId, null);
    assert.equal(Object.hasOwn(readOnly, 'campaigns'), false);
    assert.deepEqual((await load(['gateway:read', 'gateway:replay'])).campaigns, [current]);
    assert.deepEqual((await load([], true)).campaigns, [current]);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
