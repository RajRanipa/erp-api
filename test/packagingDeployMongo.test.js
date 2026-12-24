import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import mongoose from 'mongoose';

const execFileAsync = promisify(execFile);
const backendDir = fileURLToPath(new URL('..', import.meta.url));
const objectId = () => new mongoose.Types.ObjectId();

test('pre-deploy corrects the existing OCFL bag in place and can run again', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 40000,
}, async () => {
  const companyId = new mongoose.Types.ObjectId('6909ab791eb1036890994ff4');
  const otherCompanyId = objectId();
  const uri = `mongodb://127.0.0.1:28149/orient_packaging_deploy_${objectId()}?replicaSet=orient_dispatch_test`;
  const deploy = (...args) => execFileAsync(process.execPath, ['scripts/prepareCurrentArchitecture.js', ...args], {
    cwd: backendDir, env: { ...process.env, MONGO_URI: uri },
  });
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
  try {
    const db = mongoose.connection.db;
    const items = db.collection('itemmasters');
    async function seedLegacyBag(tenant) {
      const itemClassId = objectId();
      const familyId = objectId();
      const itemId = objectId();
      await db.collection('companies').insertOne({ _id: tenant });
      await db.collection('itemclasses').insertOne({ _id: itemClassId, companyId: tenant, code: 'PACKAGING' });
      await db.collection('itemfamilies').insertOne({ _id: familyId, companyId: tenant, itemClassId, code: 'PLASTIC_BAG' });
      await items.insertOne({ _id: itemId, companyId: tenant, itemClassId, familyId,
        sku: 'ITEM_PLA_001', name: 'Plastic Bag', status: 'active', baseUom: 'nos', minimumStock: 100,
        attributes: [], attributeFingerprint: 'legacy-bag', packingWriteVersion: 7, __v: 3 });
      return itemId;
    }
    const original = await seedLegacyBag(companyId);
    const other = await seedLegacyBag(otherCompanyId);
    const otherBefore = await items.findOne({ _id: other });
    const recipe = { _id: objectId(), companyId, outputItemId: objectId(), status: 'ACTIVE', components: [
      { itemId: original, quantity: 1, uom: 'nos', stage: 'PACKING' },
    ] };
    await db.collection('manufacturingrecipes').insertOne(recipe);

    await deploy();
    assert.equal((await items.findOne({ _id: original })).sku, 'ITEM_PLA_001');
    const conflictingGrade = { code: 'grade', normalizedValue: 'ld', displayValue: 'LD' };
    await items.updateOne({ _id: original }, { $set: { attributes: [conflictingGrade] } });
    await assert.rejects(deploy('--apply'), /ITEM_PLA_001.*grade/);
    const pending = await items.findOne({ _id: original });
    assert.equal(pending.sku, 'ITEM_PLA_001');
    assert.deepEqual(pending.attributes, [conflictingGrade]);
    await items.updateOne({ _id: original }, { $set: { attributes: [] } });
    await deploy('--apply');
    const bag = await items.findOne({ _id: original });
    assert.equal(bag.sku, 'PAPLHD3348');
    assert.equal(bag.status, 'active');
    assert.equal(bag.minimumStock, 100);
    assert.equal(bag.packingWriteVersion, 7);
    assert.notEqual(bag.attributeFingerprint, 'legacy-bag');
    assert.deepEqual(Object.fromEntries(bag.attributes.map(a => [a.code, a.displayValue])), {
      grade: 'HD', bag_width_in: '33 in', bag_length_in: '48 in',
    });
    assert.match(bag.searchText, /paplhd3348/);
    assert.ok(bag.searchTokens.includes('paplhd3348'));
    assert.deepEqual(await db.collection('manufacturingrecipes').findOne({ _id: recipe._id }), recipe);
    assert.deepEqual(await items.findOne({ _id: other }), otherBefore);
    assert.equal(await items.countDocuments({ companyId }), 1);

    await deploy('--apply');
    assert.deepEqual(await items.findOne({ _id: original }), bag);
    assert.deepEqual(await items.findOne({ _id: other }), otherBefore);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
