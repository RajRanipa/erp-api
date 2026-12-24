import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { buildFinishedGoodsSku, usesFinishedGoodsSku } from '../services/finishedGoodsSku.js';
import { prepareItemMasterPayload } from '../services/itemMasterService.js';

const spec = { classification_temperature: 1260, density: 128, length: 7300, width: 610, thickness: 25 };

test('blanket example encodes length and width, but leaves thickness and density numeric', () => {
  assert.equal(buildFinishedGoodsSku('BLANKET', spec), 'FGBLRT128GC00FA0025');
  assert.equal(buildFinishedGoodsSku('BLANKET', { ...spec, density: 96 }), 'FGBLRT096GC00FA0025');
  assert.equal(buildFinishedGoodsSku('BOARD', { ...spec, density: null }), 'FGBORT000GC00FA0025');
  assert.equal(buildFinishedGoodsSku('BULK', { classification_temperature: 1260 }), 'FGBURT0000000000000');
  assert.equal(buildFinishedGoodsSku('MODULE', { ...spec, length: 1234, width: 987 }), 'FGMORT128ABCDIHG025');
});

test('temperature thresholds put exactly 1425 in HT and only above 1425 in UH', () => {
  for (const [temperature, band] of [[1259, 'LT'], [1260, 'RT'], [1260.1, 'HT'], [1425, 'HT'], [1425.1, 'UH']]) {
    assert.equal(buildFinishedGoodsSku('BLANKET', { ...spec, classification_temperature: temperature }).slice(4, 6), band);
  }
});

test('SKU generation never truncates, rounds, or invents a missing temperature', () => {
  for (const bad of [{ width: 1000 }, { density: 120.5 }, { thickness: 7.5 }, { length: 10000 }, { classification_temperature: '' }]) {
    assert.throws(() => buildFinishedGoodsSku('BLANKET', { ...spec, ...bad }), { code: 'INVALID_FINISHED_GOOD_SKU_SPEC' });
  }
  assert.throws(() => buildFinishedGoodsSku('ET', spec), { code: 'INVALID_FINISHED_GOOD_SKU_SPEC' });
  assert.equal(usesFinishedGoodsSku({ code: 'BULK', itemClassId: { code: 'INTERMEDIATE' } }), false);
});

test('the Item Master payload generates the code and stores the exact temperature', () => {
  const id = () => new mongoose.Types.ObjectId();
  const family = {
    _id: id(), code: 'BLANKET', name: 'Blanket', itemClassId: { _id: id(), code: 'FINISHED_GOOD' },
    uomPolicy: { baseUom: 'roll' },
    attributeRules: Object.keys(spec).map(code => ({ required: true, identity: true, attributeId: {
      _id: id(), code, label: code, status: 'active', dataType: code === 'classification_temperature' ? 'select' : 'number',
      allowedValues: [{ value: '1260', label: '1260 °C' }],
    } })),
  };
  const input = { name: 'Test', attributes: { ...spec, classification_temperature: 1500 } };
  const document = prepareItemMasterPayload(id(), null, family, input);
  assert.equal(document.sku, 'FGBLUH128GC00FA0025');
  assert.equal(document.attributes.find(row => row.code === 'classification_temperature').valueString, '1500');
  assert.throws(() => prepareItemMasterPayload(id(), null, family, { ...input, sku: 'WRONG' }), { code: 'FINISHED_GOOD_SKU_MISMATCH' });
  const packaging = { ...family, code: 'PLASTIC_BAG', skuPrefix: 'PACK-PB', itemClassId: { _id: id(), code: 'PACKAGING' }, attributeRules: [] };
  const preserved = prepareItemMasterPayload(id(), null, packaging, { name: 'Bag', sku: 'PACK_PB-LEGACY' }, { preserveLegacySku: true });
  assert.equal(preserved.sku, 'PACK_PB-LEGACY');
  assert.throws(() => prepareItemMasterPayload(id(), null, packaging, { name: 'Bag' }), { code: 'INVALID_PACKAGING_SKU_SPEC' });
});
