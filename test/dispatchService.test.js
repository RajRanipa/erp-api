import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchIsFullyScanned, serialFromScan } from '../services/dispatchService.js';
import { generateInventorySerial } from '../utils/serialNumber.js';

test('dispatch reads product serials from the installed QR label or a barcode', () => {
  const serial = generateInventorySerial();
  assert.equal(serialFromScan(serial), serial);
  assert.equal(serialFromScan(`https://erp.orientfibertech.com/trace/${serial}`), serial);
  assert.throws(() => serialFromScan(`https://erp.orientfibertech.com/items/${serial}`));
  assert.throws(() => serialFromScan('1234567890123456'));
});

test('dispatch completion requires the exact item mix and one unique serial per unit', () => {
  const lines = [{ itemId: 'blanket', quantity: 2 }, { itemId: 'board', quantity: 1 }];
  const scans = [
    { itemId: 'blanket', serialNo: 'a' }, { itemId: 'blanket', serialNo: 'b' },
    { itemId: 'board', serialNo: 'c' },
  ];
  assert.equal(dispatchIsFullyScanned(lines, scans), true);
  assert.equal(dispatchIsFullyScanned(lines, scans.slice(1)), false);
  assert.equal(dispatchIsFullyScanned(lines, [scans[0], scans[0], scans[2]]), false);
  assert.equal(dispatchIsFullyScanned(lines, [...scans.slice(0, 2), { ...scans[2], itemId: 'wrong' }]), false);
});

test('dispatch only requires scans for lines that use serial labels', () => {
  const bulk = { itemId: 'bulk', quantity: 4, serialTracked: false };
  const roll = { itemId: 'blanket', quantity: 1 };
  const rollScan = { itemId: 'blanket', serialNo: 'a' };
  assert.equal(dispatchIsFullyScanned([bulk], []), true);
  assert.equal(dispatchIsFullyScanned([roll, bulk], [rollScan]), true);
  assert.equal(dispatchIsFullyScanned([roll, bulk], []), false);
  assert.equal(dispatchIsFullyScanned([roll, bulk], [rollScan, { itemId: 'bulk', serialNo: 'b' }]), false);
});
