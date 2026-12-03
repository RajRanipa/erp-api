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
