import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import Role from '../models/Role.js';
import { ALL_PERMISSION_KEYS } from '../config/permissionCatalog.js';
import { migrateLegacyBomPermissions, permissionImplies } from '../services/accessControlService.js';

test('BOM grants are independent of production and each other', () => {
  const keys = ['bom:read', 'bom:create', 'bom:update', 'bom:activate', 'bom:delete'];
  for (const key of keys) {
    assert.ok(ALL_PERMISSION_KEYS.includes(key));
    assert.equal(permissionImplies(['production:full'], key), false);
    assert.equal(permissionImplies([key], 'production:read'), false);
    for (const required of keys) assert.equal(permissionImplies([key], required), key === required);
  }
});

test('existing roles retain their BOM actions once while new roles receive only assigned grants', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
}, async () => {
  const companyId = new mongoose.Types.ObjectId();
  const uri = `mongodb://127.0.0.1:28149/orient_bom_permissions_${companyId}?replicaSet=orient_dispatch_test`;
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
  try {
    const roles = [
      ['reader', ['production:read'], ['bom:read']],
      ['editor', ['production:create'], ['bom:create', 'bom:update']],
      ['approver', ['production:update'], ['bom:activate']],
      ['manager', ['production:full'], ['bom:read', 'bom:create', 'bom:update', 'bom:activate']],
      ['store', ['items:read', 'inventory:read'], []],
    ];
    await Role.collection.insertMany(roles.map(([key, permissions]) => ({ companyId, key, permissions })));
    const newRole = await Role.create({ companyId, key: 'new', name: 'New', permissions: ['production:read'] });
    await Promise.all([migrateLegacyBomPermissions(), migrateLegacyBomPermissions()]);
    for (const [key, permissions, expected] of roles) {
      const role = await Role.findOne({ companyId, key }).lean();
      assert.deepEqual([...role.permissions].sort(), [...permissions, ...expected].sort());
      assert.equal(role.__v, 1);
    }
    assert.deepEqual((await Role.findById(newRole._id)).permissions, ['production:read']);

    await Role.updateOne({ companyId, key: 'reader' }, { $pull: { permissions: 'bom:read' } });
    assert.equal((await migrateLegacyBomPermissions()).modifiedCount, 0);
    assert.deepEqual((await Role.findOne({ companyId, key: 'reader' })).permissions, ['production:read']);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
