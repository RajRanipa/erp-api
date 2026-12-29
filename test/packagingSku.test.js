import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { ITEM_ATTRIBUTE_CATALOG, ITEM_FAMILY_CATALOG } from '../config/itemMasterCatalog.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import { createItemMaster, prepareItemMasterPayload, updateItemMaster } from '../services/itemMasterService.js';
import { buildPackagingSku } from '../services/packagingSku.js';

const plastic = { grade: 'HD', bag_width_in: 33, bag_length_in: 48 };
const woven = { brand_type: 'branded', bag_width_in: 35, bag_length_in: 48, print_color: 'red' };
const box = { brand_type: 'plain', width: 420, length: 420, thickness: 620 };
const id = () => new mongoose.Types.ObjectId();

function catalogFamily(code) {
  const family = ITEM_FAMILY_CATALOG.find(entry => entry.code === code);
  return { ...family, _id: id(), itemClassId: { _id: id(), code: 'PACKAGING', status: 'active' },
    attributeRules: family.attributes.map(({ attributeCode, ...rule }, displayOrder) => ({
      ...rule, displayOrder,
      attributeId: { ...ITEM_ATTRIBUTE_CATALOG.find(entry => entry.code === attributeCode), _id: id(), status: 'active' },
    })) };
}

test('generates each packaging SKU from width, length and the family-specific specifications', () => {
  for (const [family, attributes, sku] of [
    ['PLASTIC_BAG', plastic, 'PAPLHD3348'],
    ['WOVEN_BAG', woven, 'PAWOBR3548R'],
    ['WOVEN_BAG', { ...woven, brand_type: 'plain', print_color: 'Blue' }, 'PAWOPL3548B'],
    ['BOX', box, 'PABOPL420420620'],
    ['BOX', { brand_type: 'branded', width: 1050, length: 550, thickness: 185 }, 'PABOBR1050X550X185'],
    ['BOX', { ...box, length: 1000, thickness: '9999.5' }, 'PABOPL420X1000X9999P5'],
    ['BOX', { ...box, width: '95.50', length: 8, thickness: 30.25 }, 'PABOPL095500803025'],
    ['PLASTIC_BAG', { ...plastic, grade: 'ld', bag_width_in: 8, bag_length_in: '33.50' }, 'PAPLLD08335'],
  ]) {
    assert.equal(buildPackagingSku(family, attributes), sku);
    const saved = prepareItemMasterPayload(id(), null, catalogFamily(family), { name: family, attributes });
    assert.equal(saved.sku, sku);
    assert.ok(saved.searchTokens.includes(sku.toLowerCase()));
  }
});

test('validates packaging code inputs and never silently drops conflicting manual SKUs or precision', () => {
  const invalid = { code: 'INVALID_PACKAGING_SKU_SPEC' };
  for (const input of [null, '', 0, -1, 100, [33], '33.50000000000000004', 'NaN', '0x21']) {
    assert.throws(() => buildPackagingSku('PLASTIC_BAG', { ...plastic, bag_width_in: input }), invalid);
  }
  assert.throws(() => buildPackagingSku('BOX', { ...box, length: 10000 }), invalid);
  assert.throws(() => buildPackagingSku('PLASTIC_BAG', { ...plastic, grade: 'heavy duty' }), invalid);
  for (const print_color of ['', 'burnt orange']) {
    assert.throws(() => buildPackagingSku('WOVEN_BAG', { ...woven, brand_type: 'plain', print_color }), invalid);
  }
  assert.throws(() => buildPackagingSku('WOVEN_BAG', { ...woven, width: 890 }), invalid);
  assert.equal(buildPackagingSku('WOVEN_BAG', { ...woven, print_color: 'G' }), 'PAWOBR3548G');
  assert.throws(() => prepareItemMasterPayload(id(), null, catalogFamily('BOX'), {
    name: 'Box', sku: 'SOME_OTHER_CODE', attributes: box,
  }), { code: 'PACKAGING_SKU_MISMATCH' });
});

test('a saved snapshot can restore a bag with missing specifications and its original SKU', () => {
  const family = catalogFamily('PLASTIC_BAG');
  const restored = prepareItemMasterPayload(id(), null, family, { name: 'Bag', sku: 'OLD_BAG' }, { preserveLegacySku: true });
  assert.equal(restored.sku, 'OLD_BAG');
  assert.equal(restored.attributeFingerprint, 'family-default');
  const legacy = prepareItemMasterPayload(id(), null, catalogFamily('WOVEN_BAG'), {
    name: 'Old woven', sku: 'OLD_WOVEN', attributes: { brand_type: 'plain', width: 889.75, length: 1219.2 },
  }, { preserveLegacySku: true });
  assert.equal(legacy.sku, 'OLD_WOVEN');
  assert.equal(legacy.attributes.find(attribute => attribute.code === 'width').displayValue, '889.75 mm');
});

test('creating or editing a bag reports a decimal SKU collision with the conflicting code', async t => {
  const family = catalogFamily('PLASTIC_BAG');
  const tenant = id();
  const input = { name: 'HD Bag', familyId: family._id, attributes: { ...plastic, bag_width_in: 33.1, bag_length_in: 23 } };
  const alternative = { ...input, attributes: { ...plastic, bag_width_in: 33, bag_length_in: 12.3 } };
  const first = prepareItemMasterPayload(tenant, null, family, input);
  const second = prepareItemMasterPayload(tenant, null, family, alternative);
  assert.equal(first.sku, second.sku);
  assert.notEqual(first.attributeFingerprint, second.attributeFingerprint);
  const duplicate = () => { throw Object.assign(new Error('duplicate'), { code: 11000, keyPattern: { companyId: 1, sku: 1 } }); };
  t.mock.method(ItemFamily, 'findOne', () => ({ populate() { return this; }, lean: () => family }));
  t.mock.method(ItemMaster, 'create', duplicate);
  const error = { code: 'DUPLICATE_ITEM_MASTER', statusCode: 409, details: { sku: first.sku } };
  await assert.rejects(createItemMaster(tenant, null, alternative), error);
  const old = prepareItemMasterPayload(tenant, null, family, { ...input, attributes: plastic });
  t.mock.method(ItemMaster, 'findOne', () => ({ ...old, _id: id(), save: duplicate }));
  await assert.rejects(updateItemMaster(tenant, id(), null, alternative), error);
});
