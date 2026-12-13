import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import User from '../models/User.js';
import ItemMaster from '../models/ItemMaster.js';
import Invite from '../models/Invite.js';
import { meUser } from '../controllers/usersController.js';
import { getItemMaster, prepareItemMasterPayload } from '../services/itemMasterService.js';
import { formatDisplayName, formatUserForDisplay } from '../utils/displayName.js';

const id = () => new mongoose.Types.ObjectId();

test('display names capitalize lowercase words and hyphen components while preserving intentional case', () => {
  assert.equal(formatDisplayName('raj patel'), 'Raj Patel');
  assert.equal(formatDisplayName('raj Patel'), 'Raj Patel');
  assert.equal(formatDisplayName('orwool blanket'), 'Orwool Blanket');
  assert.equal(formatDisplayName('éloïse  jean–luc NASA iPhone 128kg'), 'Éloïse  Jean–Luc NASA iPhone 128kg');
  assert.equal(formatDisplayName('oddball raj-patel@example.invalid'), 'Oddball raj-patel@example.invalid');
  assert.equal(formatDisplayName('किरण  '), 'किरण  ');
  assert.equal(formatDisplayName(null), null);
});

test('document creation and prepared catalog imports capitalize only name fields', () => {
  const user = new User({ fullName: ' raj patel ', email: 'raj@example.invalid' });
  assert.equal(user.fullName, 'Raj Patel');
  assert.equal(user.email, 'raj@example.invalid');
  assert.equal(new Invite({ inviteeName: ' new user ' }).inviteeName, 'New User');

  const family = { _id: id(), itemClassId: { _id: id(), code: 'PACKAGING' }, code: 'PLASTIC_BAG',
    name: 'plastic bag family', attributeRules: [], uomPolicy: { baseUom: 'nos' } };
  const payload = prepareItemMasterPayload(id(), null, family, {
    sku: 'PB-001', name: ' orwool blanket ', description: 'raw item text',
  }, { preserveLegacySku: true });
  assert.equal(payload.name, 'Orwool Blanket');
  assert.equal(payload.description, 'raw item text');
  assert.equal(payload.sku, 'PB-001');
  assert.equal(payload.baseUom, 'nos');
  assert.equal(new ItemMaster({ name: ' sample blanket ' }).name, 'Sample Blanket');
});

test('formatting a legacy user for display does not modify the stored value', () => {
  const raw = { fullName: 'raj patel', email: 'raj@example.invalid' };
  assert.deepEqual(formatUserForDisplay(raw), { ...raw, fullName: 'Raj Patel' });
  assert.equal(raw.fullName, 'raj patel');
  assert.equal(User.hydrate(raw).fullName, 'raj patel');
});

test('account and catalog read APIs format legacy names; future query writes save canonical casing', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 30000,
}, async () => {
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_names_${id()}?replicaSet=orient_dispatch_test`, {
    serverSelectionTimeoutMS: 5000,
  });
  try {
    const userId = id();
    const itemId = id();
    const companyId = id();
    await User.collection.insertOne({ _id: userId, companyId, fullName: 'raj patel', email: 'raj@example.invalid' });
    await ItemMaster.collection.insertOne({ _id: itemId, companyId, name: 'orwool blanket', sku: 'RAW-001',
      familyId: id(), itemClassId: id(), attributeFingerprint: 'name-fixture' });

    let body;
    await meUser({ user: { userId, companyId } }, { json(value) { body = value; return value; } });
    assert.equal(body.user.fullName, 'Raj Patel');
    assert.equal((await getItemMaster(companyId, itemId)).name, 'Orwool Blanket');
    assert.equal((await User.collection.findOne({ _id: userId })).fullName, 'raj patel');
    assert.equal((await ItemMaster.collection.findOne({ _id: itemId })).name, 'orwool blanket');

    await User.findByIdAndUpdate(userId, { $set: { fullName: 'raj kumar patel' } }, { runValidators: true });
    await ItemMaster.updateOne({ _id: itemId, companyId }, { $set: { name: 'orwool blanket HT' } }, { runValidators: true });
    assert.equal((await User.collection.findOne({ _id: userId })).fullName, 'Raj Kumar Patel');
    assert.equal((await ItemMaster.collection.findOne({ _id: itemId })).name, 'Orwool Blanket HT');
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
