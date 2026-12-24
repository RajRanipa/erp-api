import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import ItemClass from '../models/ItemClass.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import { migratePackagingSkus } from '../scripts/migratePackagingSkus.js';

test('packaging rename keeps IDs, skips ambiguous rows, and is idempotent', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
}, async () => {
  const companyId = new mongoose.Types.ObjectId();
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_packaging_rename_${companyId}?replicaSet=orient_dispatch_test`,
    { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
  try {
    await ItemMaster.createIndexes();
    const packing = await ItemClass.create({ companyId, name: 'Packaging', code: 'PACKAGING' });
    async function family(code) {
      return ItemFamily.create({ companyId, itemClassId: packing._id, name: code, code,
        skuPrefix: code, uomPolicy: { baseUom: 'nos' } });
    }
    const bag = await family('PLASTIC_BAG');
    const box = await family('BOX');
    const woven = await family('WOVEN_BAG');
    const other = await family('OTHER');
    async function saveItem(family, sku, specs, tenant = companyId) {
      const attributes = Object.entries(specs).map(([code, value]) => ({
        code, attributeId: new mongoose.Types.ObjectId(), dataType: typeof value === 'number' ? 'number' : 'text',
        normalizedValue: String(value), displayValue: String(value),
      }));
      return ItemMaster.create({ companyId: tenant, itemClassId: packing._id, familyId: family._id,
        name: family.name, sku, attributes, attributeFingerprint: sku, baseUom: 'nos', status: 'active' });
    }
    const plastic = (width, length) => ({ grade: 'HD', bag_width_in: width, bag_length_in: length });
    const first = await saveItem(bag, 'OLD_BAG', plastic(8, 33.5));
    const cuboid = await saveItem(box, 'OLD_BOX', { brand_type: 'plain', width: 95, length: 420, thickness: 620 });
    await saveItem(bag, 'GENERIC', {});
    await saveItem(woven, 'METRIC_WOVEN', { brand_type: 'plain', print_color: 'red', width: 950, length: 1050 });
    await saveItem(bag, 'COLLISION_ONE', plastic(33.1, 23));
    await saveItem(bag, 'COLLISION_TWO', plastic(33, 12.3));
    await saveItem(bag, 'UNAVAILABLE', plastic(33, 48));
    await saveItem(other, 'PAPLHD3348', {});
    const otherTenant = await saveItem(bag, 'PAPLHD08335', {}, new mongoose.Types.ObjectId());
    const oldSkus = async () => (await ItemMaster.find({ companyId }).distinct('sku')).sort();
    const before = await oldSkus();
    const preview = await migratePackagingSkus(companyId);
    assert.deepEqual(await oldSkus(), before);
    assert.deepEqual(preview.filter(row => row.result === 'ready').map(row => row.targetSku).sort(),
      ['PABOPL095420620', 'PAPLHD08335']);
    for (const [sku, issue] of [
      ['GENERIC', /grade/i], ['METRIC_WOVEN', /inches/i], ['UNAVAILABLE', /already assigned/i],
      ['COLLISION_ONE', /same SKU/i], ['COLLISION_TWO', /same SKU/i],
    ]) assert.match(preview.find(row => row.sku === sku).issue, issue);
    const report = await migratePackagingSkus(companyId, true);
    assert.equal(report.filter(row => row.result === 'renamed').length, 2);
    const updated = await ItemMaster.findById(first._id).select('+searchTokens');
    assert.equal(updated.sku, 'PAPLHD08335');
    assert.ok(updated.searchTokens.includes('paplhd08335'));
    assert.equal(updated.status, first.status);
    assert.equal(updated.attributeFingerprint, first.attributeFingerprint);
    assert.equal((await ItemMaster.findById(cuboid._id)).sku, 'PABOPL095420620');
    assert.equal((await ItemMaster.findById(otherTenant._id)).__v, otherTenant.__v);
    const repeat = await migratePackagingSkus(companyId, true);
    assert.equal(repeat.filter(row => row.result === 'current').length, 2);
    assert.equal(repeat.filter(row => row.result === 'renamed').length, 0);
    assert.equal((await ItemMaster.findById(first._id)).__v, updated.__v);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
