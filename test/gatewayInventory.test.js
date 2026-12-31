import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGatewayInventoryReceiptInput,
  buildGatewayPrintJob,
  gatewayIdentityForRecord,
  gatewayQuantityForItem,
  shouldAutoPackGatewayReceipt,
} from '../services/gatewayInventoryService.js';
import { eligibleGatewayPlasticBagItems, gatewayBlanketPackingComponents } from '../services/inventoryService.js';
import { parseGatewaySizeFields, resolveGatewayDimensions } from '../utils/gatewayDimensions.js';

const baseRecord = {
  companyId: 'company-1',
  warehouseId: 'warehouse-1',
  gatewayId: 'pi-gateway-1',
  recordId: 'record-1',
  scaleNo: 1,
  weightKg: 14.2,
  statusOk: true,
  productCode: 1,
  batchNo: 'Batch Aug 26',
  productionId: 'production-1',
  campaignId: 'campaign-1',
  at: '2026-08-02T06:08:00.000Z',
};

test('gateway maps PLC Blanket specifications to Item Master identity', () => {
  assert.deepEqual(gatewayIdentityForRecord({
    productCode: 1,
    temperatureValue: 1260,
    densityValue: 128,
    sizeCode: 4,
  }), {
    familyCode: 'BLANKET',
    attributes: [
      { code: 'classification_temperature', normalizedValue: '1260' },
      { code: 'density', normalizedValue: '128' },
      { code: 'length', normalizedValue: '7620' },
      { code: 'width', normalizedValue: '610' },
      { code: 'thickness', normalizedValue: '25' },
    ],
  });
});

test('gateway supports direct new-system identities for Bulk, Module and ET', () => {
  assert.deepEqual(gatewayIdentityForRecord({
    productCode: 2,
    temperatureValue: 1260,
  }), {
    familyCode: 'BULK',
    attributes: [{ code: 'classification_temperature', normalizedValue: '1260' }],
  });
  assert.equal(gatewayIdentityForRecord({
    productCode: 4,
    temperatureValue: 1260,
    densityValue: 220,
    sizeCode: 2,
  }).familyCode, 'MODULE');
  assert.deepEqual(gatewayIdentityForRecord({
    productCode: 5,
    temperatureValue: 1260,
  }), {
    familyCode: 'ET',
    attributes: [{ code: 'classification_temperature', normalizedValue: '1260' }],
  });
});

test('gateway rejects an unknown Blanket size before inventory posting', () => {
  assert.throws(
    () => gatewayIdentityForRecord({
      productCode: 1,
      temperatureValue: 1260,
      densityValue: 128,
      sizeCode: 99,
    }),
    error => error?.code === 'INVALID_SIZE_CODE',
  );
});

test('gateway matches direct whole millimetres alongside queued legacy size codes', () => {
  const record = { productCode: 1, temperatureValue: 1260, densityValue: 128 };
  const dimensions = { length: 7300, width: 610, thickness: 8 };
  assert.deepEqual(gatewayIdentityForRecord({ ...record, dimensions }),
    gatewayIdentityForRecord({ ...record, sizeCode: 9 }));
  assert.deepEqual(resolveGatewayDimensions({ dimensions: { ...dimensions, thickness: 17 } }),
    { ...dimensions, thickness: 17 });
  assert.deepEqual(parseGatewaySizeFields({ dimensions }, 1), { dimensions });
  assert.deepEqual(parseGatewaySizeFields({ sizeCode: '99' }, 1), { sizeCode: 99 });
  assert.deepEqual(parseGatewaySizeFields({ sizeCode: 0 }, 5), { sizeCode: 0 });
  assert.deepEqual(parseGatewaySizeFields({}, 5), {});
});

test('gateway rejects contradictory or incomplete direct sizes', () => {
  const dimensions = { length: 7300, width: 610, thickness: 8 };
  for (const input of [
    {}, { dimensions: null }, { dimensions: { length: 7300 } },
    { dimensions: { ...dimensions, length: '7300' } },
    { dimensions: { ...dimensions, width: -610 } },
    { dimensions: { ...dimensions, thickness: 8.5 } },
    { dimensions: { ...dimensions, unit: 'cm' } }, { dimensions, sizeCode: 8 },
  ]) {
    assert.throws(() => parseGatewaySizeFields(input, 1), { code: 'INVALID_GATEWAY_DIMENSIONS' });
  }
  assert.deepEqual(parseGatewaySizeFields({ dimensions, sizeCode: 9 }, 1), { dimensions, sizeCode: 9 });
});

test('a new code 4 receipt records two Module Strip pieces with one measured bundle weight', () => {
  assert.deepEqual(gatewayIdentityForRecord({
    productCode: 4,
    moduleStripCount: 2,
    temperatureValue: 1425,
    densityValue: 128,
    sizeCode: 2,
  }), {
    familyCode: 'MODULE_STRIP',
    attributes: [
      { code: 'classification_temperature', normalizedValue: '1425' },
      { code: 'density', normalizedValue: '128' },
      { code: 'length', normalizedValue: '3650' },
      { code: 'width', normalizedValue: '610' },
      { code: 'thickness', normalizedValue: '50' },
    ],
  });

  const strip = {
    _id: 'strip-item', baseUom: 'nos', catchUom: 'kg', catchMode: 'MEASURED',
    trackingPolicy: { lotTracked: true, serialTracked: false },
  };
  const input = { ...baseRecord, productCode: 4, moduleStripCount: 2, item: strip };
  const receipt = buildGatewayInventoryReceiptInput(input);
  assert.equal(receipt.quantity, 2);
  assert.equal(receipt.catchQuantity, baseRecord.weightKg);
  assert.equal(receipt.units, undefined);
  assert.equal(receipt.processStatus, 'AVAILABLE');
  assert.equal(shouldAutoPackGatewayReceipt('MODULE_STRIP', receipt), false);
  assert.equal(buildGatewayInventoryReceiptInput({ ...input, statusOk: false }).qualityStatus, 'REJECTED');
  assert.throws(() => buildGatewayInventoryReceiptInput({ ...input, item: { ...strip, catchUom: null } }),
    { code: 'GATEWAY_UOM_MISMATCH' });
});

test('gateway builds one traceable Blanket receipt with authoritative PLC weight', () => {
  const input = buildGatewayInventoryReceiptInput({
    ...baseRecord,
    item: {
      _id: 'blanket-item',
      baseUom: 'roll',
      catchUom: 'kg',
      trackingPolicy: { serialTracked: true },
    },
  });
  assert.equal(input.quantity, 1);
  assert.equal(input.catchQuantity, 14.2);
  assert.equal(input.lotNo, 'BATCH-AUG-26-OK');
  assert.equal(input.sourceType, 'PROD_GATEWAY');
  assert.equal(input.idempotencyKey, 'PROD_GATEWAY:company-1:pi-gateway-1:record-1:1');
  assert.equal(input.receiptMode, 'PRODUCTION');
  assert.deepEqual(input.units, [{
    catchQuantity: 14.2,
    catchSource: 'PLC_PI',
    manufacturedAt: new Date(baseRecord.at),
    measuredAt: new Date(baseRecord.at),
  }]);
});

test('the PLC empty band cannot produce a Blanket receipt, including a rejected roll', () => {
  const input = { ...baseRecord, item: { _id: 'blanket-item', baseUom: 'roll', catchUom: 'kg' } };
  for (const weightKg of [0, 0.049, 0.05, Math.fround(0.05)]) {
    for (const statusOk of [true, false]) {
      assert.throws(() => buildGatewayInventoryReceiptInput({ ...input, weightKg, statusOk }),
        { code: 'GATEWAY_EMPTY_BLANKET_WEIGHT' });
    }
    assert.equal(buildGatewayPrintJob({
      document: { ...baseRecord, weightKg }, serial: { serialNo: '2809188586113070' },
    }), null);
  }
  assert.equal(buildGatewayInventoryReceiptInput({ ...input, weightKg: 0.051 }).catchQuantity, 0.051);
  assert.equal(buildGatewayInventoryReceiptInput({
    ...input, productCode: 5, item: { baseUom: 'kg' }, weightKg: 0.05,
  }).quantity, 0.05);
});

test('NC gateway receipt records one roll and the actual kg for its item without a trace unit', () => {
  const input = buildGatewayInventoryReceiptInput({
    ...baseRecord, statusOk: false, weightKg: 11.25,
    item: { _id: 'blanket-item', baseUom: 'roll', catchUom: 'kg', trackingPolicy: { serialTracked: true } },
  });
  assert.equal(input.itemId, 'blanket-item');
  assert.equal(input.quantity, 1);
  assert.equal(input.catchQuantity, 11.25);
  assert.equal(input.qualityStatus, 'REJECTED');
  assert.equal(input.units, undefined);
});

test('gateway uses weight as ET quantity and does not create an ET serial', () => {
  const input = buildGatewayInventoryReceiptInput({
    ...baseRecord,
    productCode: 5,
    statusOk: false,
    weightKg: 3.25,
    item: {
      _id: 'et-item',
      baseUom: 'kg',
      catchUom: null,
      trackingPolicy: { serialTracked: false },
    },
  });
  assert.equal(input.quantity, 3.25);
  assert.equal(input.catchQuantity, undefined);
  assert.equal(input.qualityStatus, 'AVAILABLE');
  assert.equal(input.units, undefined);
});

test('gateway records measured Bulk bag weight as catch quantity', () => {
  const item = {
    _id: 'bulk-item',
    baseUom: 'bag',
    catchUom: 'kg',
    trackingPolicy: { serialTracked: false },
  };
  assert.equal(gatewayQuantityForItem(19.8, item), 1);
  const input = buildGatewayInventoryReceiptInput({
    ...baseRecord,
    productCode: 2,
    weightKg: 19.8,
    item,
  });
  assert.equal(input.quantity, 1);
  assert.equal(input.catchQuantity, 19.8);
  assert.equal(input.units, undefined);
});

test('only accepted gateway Blankets are automatically plastic packed', () => {
  assert.equal(shouldAutoPackGatewayReceipt('BLANKET', { qualityStatus: 'AVAILABLE' }), true);
  assert.equal(shouldAutoPackGatewayReceipt('BLANKET', { qualityStatus: 'REJECTED' }), false);
  assert.equal(shouldAutoPackGatewayReceipt('BULK', { qualityStatus: 'AVAILABLE' }), false);
});

test('only active consumable Plastic Bags counted in nos qualify for inner packing', () => {
  const common = {
    status: 'active',
    familyId: { code: 'PLASTIC_BAG' },
    itemClassId: { code: 'PACKAGING' },
    capabilities: { inventory: true, consumable: true },
  };
  assert.deepEqual(
    eligibleGatewayPlasticBagItems([
      { _id: 'legacy-kg-bag', baseUom: 'kg', ...common },
      { _id: 'current-nos-bag', baseUom: 'nos', ...common },
      { _id: 'inactive-bag', baseUom: 'nos', ...common, status: 'archived' },
    ]).map(item => item._id),
    ['current-nos-bag'],
  );
});

test('existing gateway BOMs retain per-SKU quantities and packaging units', () => {
  const packaging = {
    status: 'active', capabilities: { inventory: true, consumable: true },
    familyId: { code: 'PLASTIC_BAG' }, itemClassId: { code: 'PACKAGING' },
  };
  const first = { ...packaging, _id: 'legacy-a', baseUom: 'kg' };
  const second = { ...packaging, _id: 'legacy-b', baseUom: 'kg' };
  const recipe = {
    basisQuantity: 4, items: [first, second],
    components: [
      { itemId: second._id, quantity: 1 }, { itemId: first._id, quantity: 2 },
      { itemId: second._id, quantity: 1 },
    ],
  };
  const result = gatewayBlanketPackingComponents(recipe, 'ROLL', new Date(baseRecord.at));
  assert.deepEqual(result.map(({ item, quantity }) => [item._id, item.baseUom, quantity]).sort(), [
    [first._id, 'kg', 0.5], [second._id, 'kg', 0.5],
  ]);
  const bag = { ...packaging, _id: 'bag', baseUom: 'nos' };
  const threeRolls = {
    items: [bag], basisQuantity: 3,
    components: Array.from({ length: 3 }, () => ({ itemId: bag._id, quantity: 1 })),
  };
  assert.deepEqual(gatewayBlanketPackingComponents(threeRolls, 'ROLL', new Date(baseRecord.at)),
    [{ item: bag, quantity: 1 }]);
});

test('accepted Blanket response exposes an idempotent printer-ready label job', () => {
  const printJob = buildGatewayPrintJob({
    document: {
      _id: 'production-1',
      recordId: 'record-1',
      productCode: 1,
      statusOk: true,
      weightKg: 14.2,
      at: '2026-08-02T06:08:00.000Z',
    },
    serial: {
      serialNo: '2809188586113070',
      catchQuantity: 14.2,
      catchUom: 'kg',
      manufacturedAt: '2026-08-02T06:08:00.000Z',
      qualityStatus: 'ACCEPTED',
      traceSnapshot: {
        manufacturerName: 'OCFL',
        productName: 'orewool blanket',
        sku: 'ITEM_ORE_001',
        lotNo: 'GW-20260802-OK-PB',
        specifications: [{ code: 'density', label: 'Density', value: '128', unit: 'kg/m³' }],
      },
    },
  });

  assert.equal(printJob.schemaVersion, '1.0');
  assert.equal(printJob.jobId, 'SERIAL_LABEL:2809188586113070');
  assert.equal(printJob.template, 'BLANKET_ROLL_BARCODE_V1');
  assert.equal(printJob.copies, 1);
  assert.equal(printJob.data.serialNo, '2809188586113070');
  assert.deepEqual(printJob.data.weight, { value: 14.2, uom: 'kg' });
  assert.deepEqual(printJob.barcode, { format: 'CODE_128', value: '2809188586113070' });
  assert.equal(printJob.qr, undefined);
  assert.equal(printJob.traceUrl, undefined);
});

test('rejected Blanket and non-Blanket records do not request customer labels', () => {
  const serial = { serialNo: '2809188586113070' };
  assert.equal(buildGatewayPrintJob({
    document: { productCode: 1, statusOk: false },
    serial,
  }), null);
  assert.equal(buildGatewayPrintJob({
    document: { productCode: 2, statusOk: true },
    serial,
  }), null);
});
