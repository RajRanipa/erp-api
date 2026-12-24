import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../utils/errorHandler.js';
import {
  calculateSale, parseAmountPaise, salesJournal, validateGstin, validateStateCode,
} from '../services/salesAccounting.js';

const blanket = Object.freeze({
  description: ' Blanket ', hsn: '6806', quantity: 1, unit: 'roll', rate: '100', gstRate: '18',
  itemId: 'stock-item', sourceLine: 1,
});
const sale = (changes = {}) => calculateSale({ sellerStateCode: '24', placeOfSupply: '24', lines: [blanket], ...changes });
const invalid = action => assert.throws(action, err => err instanceof AppError && err.statusCode === 400);
const reverse = journal => journal.map(({ account, debitPaise, creditPaise }) =>
  ({ account, debitPaise: creditPaise, creditPaise: debitPaise }));

test('local mixed-rate lines preserve stock identifiers and apply invoice discounts before GST', () => {
  const { lines, ...totals } = sale({
    lines: [
      { ...blanket, quantity: '2.5', rate: '123.4567', unit: 'kg', discountPercent: '10', totalPaise: -1 },
      { ...blanket, quantity: 2, gstRate: 5, sourceLine: 2 },
    ],
    roundOff: true,
  });
  assert.deepEqual(lines[0], {
    ...blanket, description: 'Blanket', quantity: 2.5, rate: 123.4567, unit: 'kg', discountPercent: 10, gstRate: 18,
    discountPaise: 3086, taxablePaise: 27778, cgstPaise: 2500, sgstPaise: 2500, igstPaise: 0, totalPaise: 32778,
  });
  assert.equal(lines[1].discountPercent, 0);
  assert.deepEqual(totals, {
    discountPaise: 3086, taxablePaise: 47778, cgstPaise: 3000, sgstPaise: 3000,
    igstPaise: 0, roundOffPaise: 22, totalPaise: 53800,
  });
});

test('GST-inclusive prices retain the exact discounted value and equal local components', () => {
  const lines = [{ ...blanket, rate: 118, discountPercent: 10 }];
  const interstate = sale({ placeOfSupply: 27, taxInclusive: true, lines });
  assert.equal(interstate.discountPaise, 1180);
  assert.equal(interstate.totalPaise, 10620);
  assert.equal(interstate.taxablePaise, 9000);
  assert.equal(interstate.igstPaise, 1620);
  assert.equal(interstate.cgstPaise + interstate.sgstPaise, 0);

  const local = sale({ taxInclusive: true });
  assert.equal(local.cgstPaise, 763);
  assert.equal(local.sgstPaise, 763);
  assert.equal(local.taxablePaise, 8474);
  assert.equal(local.totalPaise, 10000);
});

test('quantity, rate, discount and tax ties round half up with decimal inputs', () => {
  const { lines } = sale({ placeOfSupply: '09', lines: [
    { ...blanket, rate: 1.005, gstRate: 0 },
    { ...blanket, rate: 5000, quantity: '0.000001', gstRate: 0 },
    { ...blanket, rate: 1, gstRate: '0.125', discountPercent: 0.5 },
    { ...blanket, rate: '0.1', quantity: 1, gstRate: 5 },
  ] });
  assert.deepEqual(lines.map(line => line.totalPaise), [101, 1, 99, 11]);
  assert.equal(parseAmountPaise('0.29'), 29);
  assert.equal(parseAmountPaise(0.29), 29);
  assert.equal(parseAmountPaise('001.05'), 105);
});

test('rounding to the rupee posts the correct gain or loss and reverses with a credit note', () => {
  for (const [rate, adjustment, total] of [[1.49, -49, 100], [1.50, 50, 200]]) {
    const totals = sale({ lines: [{ ...blanket, rate, gstRate: 0 }], roundOff: true });
    assert.equal(totals.roundOffPaise, adjustment);
    const journal = salesJournal({ kind: 'INVOICE', totals, paymentMode: 'CREDIT' });
    assert.deepEqual(journal, [
      { account: 'RECEIVABLES', debitPaise: total, creditPaise: 0 },
      { account: 'SALES', debitPaise: 0, creditPaise: total - adjustment },
      { account: 'ROUND_OFF', debitPaise: Math.max(0, -adjustment), creditPaise: Math.max(0, adjustment) },
    ]);
    assert.deepEqual(salesJournal({ kind: 'CREDIT_NOTE', totals }), reverse(journal));
  }
});

test('sales, debit and credit notes balance the correct output tax accounts for each jurisdiction', () => {
  for (const [sellerStateCode, placeOfSupply, taxes] of [
    ['24', '24', ['OUTPUT_CGST', 'OUTPUT_SGST']],
    ['04', '04', ['OUTPUT_CGST', 'OUTPUT_UTGST']],
    ['24', '04', ['OUTPUT_IGST']],
  ]) {
    const totals = sale({ sellerStateCode, placeOfSupply });
    const journal = salesJournal({ kind: 'INVOICE', totals, sellerStateCode });
    assert.deepEqual(journal, [
      { account: 'RECEIVABLES', debitPaise: 11800, creditPaise: 0 },
      { account: 'SALES', debitPaise: 0, creditPaise: 10000 },
      ...taxes.map(account => ({ account, debitPaise: 0, creditPaise: 1800 / taxes.length })),
    ]);
    assert.deepEqual(salesJournal({ kind: 'DEBIT_NOTE', totals, sellerStateCode }), journal);
    assert.deepEqual(salesJournal({ kind: 'CREDIT_NOTE', totals, sellerStateCode }), reverse(journal));
  }
});

test('a partial credit leaves original invoice rounding for the final credit', () => {
  const original = sale({ roundOff: true, lines: [{ ...blanket, rate: 100.49, gstRate: 0 }] });
  const partial = sale({ lines: [{ ...blanket, rate: 50.25, gstRate: 0 }] });
  const totals = { ...original, taxablePaise: original.taxablePaise - partial.taxablePaise,
    totalPaise: original.totalPaise - partial.totalPaise };
  const journal = salesJournal({ kind: 'CREDIT_NOTE', totals });
  assert.equal(journal[0].creditPaise, 4975);
  assert.equal(journal[1].debitPaise, 5024);
  assert.equal(journal[2].creditPaise, 49);
  invalid(() => salesJournal({ kind: 'INVOICE', totals }));
});

test('cash and bank payments clear receivables and refunds have the opposite effect', () => {
  for (const paymentMode of ['CASH', 'BANK']) {
    const payment = { paymentMode, amountPaise: 7500 };
    const receipt = salesJournal({ ...payment, kind: 'RECEIPT' });
    assert.deepEqual(receipt, [
      { account: paymentMode, debitPaise: 7500, creditPaise: 0 },
      { account: 'RECEIVABLES', debitPaise: 0, creditPaise: 7500 },
    ]);
    assert.deepEqual(salesJournal({ ...payment, kind: 'REFUND' }), reverse(receipt));
  }
});

test('domestic state codes and PAN-format GSTINs normalize without accepting obsolete or foreign codes', () => {
  assert.equal(validateStateCode(1), '01');
  assert.equal(validateStateCode(' 26 '), '26');
  assert.equal(validateGstin(' 24abcde1234f1z5 '), '24ABCDE1234F1Z5');
  for (const code of ['00', '25', 28, 39, 96, 99, '01.0', [24], null]) invalid(() => validateStateCode(code));
  for (const gstin of ['25ABCDE1234F1Z5', '24ABCDE1234F1Y5', '24ABCDE1234F1Z', null]) invalid(() => validateGstin(gstin));
});

test('invalid decimals, coercions, missing data, forged totals and unsafe sums fail closed', () => {
  for (const amount of [NaN, Infinity, -1, 0, '1.005', '+1', '1e4', '0x10', '1,200', {}, true, '', null, '90071992547409.92']) {
    invalid(() => parseAmountPaise(amount));
  }
  for (const changes of [
    { rate: '1.00005' }, { quantity: '0.0000001' }, { gstRate: -1 }, { discountPercent: 100 },
    { gstRate: undefined }, { discountPercent: -1 }, { gstRate: 101 }, { rate: 0 }, { quantity: -1 },
    { unit: '' }, { hsn: '0000' }, { hsn: '12345' }, { description: '  ' }, { rate: 1e10, quantity: 1e6 },
  ]) invalid(() => sale({ lines: [{ ...blanket, ...changes }] }));
  const large = { ...blanket, rate: 1e8, quantity: 500000 };
  invalid(() => sale({ lines: [large, large] }));
  invalid(() => sale({ lines: [] }));
  invalid(() => sale({ taxInclusive: 'false' }));
  invalid(() => sale({ roundOff: 1 }));
  invalid(() => salesJournal({ kind: 'INVOICE', totals: { ...sale(), totalPaise: 11801 } }));
  invalid(() => salesJournal({ kind: 'RECEIPT', paymentMode: 'BANK', amountPaise: 0.1 }));
  invalid(() => salesJournal({ kind: 'REFUND', paymentMode: 'CREDIT', amountPaise: 50 }));
  invalid(() => salesJournal({ kind: 'OTHER' }));
});
