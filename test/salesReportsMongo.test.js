import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import SalesVoucher from '../models/SalesVoucher.js';
import { calculateSale, salesJournal } from '../services/salesAccounting.js';
import { salesReport } from '../services/salesReports.js';

const id = () => new mongoose.Types.ObjectId();

test('sales reports validate scopes, dates and filters before querying', async () => {
  for (const query of [
    { view: 'unknown' }, { view: 'ledger' }, { customerId: { $ne: null } }, { from: '2025-02-29' },
    { from: '2025-04-30', to: '2025-04-01' }, { page: -1 }, { page: '1.5' }, { kind: 'OTHER' }, { search: ['match'] },
  ]) await assert.rejects(salesReport({ companyId: id() }, query), { statusCode: 400 });
  await assert.rejects(salesReport({}, {}), { statusCode: 400 });
});

test('sales reports carry signed balances, posted reversals and original due dates across pages', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 20000,
}, async () => {
  const db = 'orient_sales_reports_test_' + id();
  await mongoose.connect('mongodb://127.0.0.1:28149/' + db + '?replicaSet=orient_dispatch_test', { serverSelectionTimeoutMS: 5000 });
  try {
    await SalesVoucher.init();
    const companyId = id(), customerId = id();
    const report = query => salesReport({ companyId: String(companyId) }, query);
    const account = query => report({ customerId: String(customerId), ...query });
    const price = rate => calculateSale({
      sellerStateCode: '24', placeOfSupply: '24',
      lines: [{ description: 'Blanket', hsn: '6806', unit: 'roll', rate, quantity: 1, gstRate: 18 }],
    });
    const invoice = {
      _id: id(), companyId, customerId, customer: { name: 'A+ Industries' }, createdAt: new Date('2025-04-01T08:00:00Z'),
      number: 'INV-1', date: '2025-04-01', dueDate: '2025-04-07', kind: 'INVOICE', salesSign: 1,
      receivablePaise: 11800, totals: price(100), lines: price(100).lines, journal: salesJournal({ kind: 'INVOICE', totals: price(100) }),
    };
    const receipt = {
      ...invoice, _id: id(), invoiceId: invoice._id, number: 'PAY-1', date: '2025-04-02', kind: 'RECEIPT', salesSign: 0,
      receivablePaise: -5000, totals: { totalPaise: 5000 }, lines: [],
      journal: salesJournal({ kind: 'RECEIPT', amountPaise: 5000, paymentMode: 'BANK' }),
    };
    const credit = {
      ...receipt, _id: id(), number: 'CN-1', kind: 'CREDIT_NOTE', salesSign: -1, receivablePaise: -2360,
      totals: price(20), lines: price(20).lines, journal: salesJournal({ kind: 'CREDIT_NOTE', totals: price(20) }),
    };
    const reversal = {
      ...credit, _id: id(), number: 'RV-1', date: '2025-04-04', kind: 'REVERSAL', reversalOf: credit._id,
      salesSign: 1, receivablePaise: 2360, journal: salesJournal({ kind: 'DEBIT_NOTE', totals: price(20) }),
    };
    const another = { customerId: id(), customer: { name: 'AA Industries' } };
    const second = { ...invoice, ...another, _id: id(), number: 'INV-2' };
    const rows = [
      invoice, receipt, credit, reversal, second,
      { ...receipt, ...another, _id: id(), invoiceId: second._id, number: 'PAY-2', receivablePaise: -11800,
        journal: salesJournal({ kind: 'RECEIPT', amountPaise: 11800, paymentMode: 'CASH' }) },
      { ...credit, ...another, _id: id(), invoiceId: second._id, number: 'CN-2' },
      { ...invoice, _id: id(), companyId: id() },
    ];
    await SalesVoucher.collection.insertMany(rows.map(row => ({ ...row, requestId: row.number })));
    const register = await report({ search: 'A+' });
    assert.equal(register.total, 4);
    assert.equal(register.summary.totalPaise, 11800);
    assert.equal(register.summary.taxPaise, 1800);
    assert.equal(register.summary.receivablePaise, 6800);
    assert.equal((await account({ kind: 'RECEIPT' })).total, 1);
    const open = await report({ view: 'outstanding', from: '2025-04-09', to: '2025-04-10' });
    assert.deepEqual(open.summary, {
      debtorPaise: 6800, overduePaise: 6800, creditPaise: 2360, netPaise: 4440, asOf: '2025-04-10',
    });
    assert.deepEqual(open.rows.map(row => row.overdueDays), [3, 0]);
    assert.equal((await report({ view: 'outstanding', search: 'INV-1', to: '2025-04-02' })).summary.netPaise, 4440);
    const ledger = await account({ view: 'ledger', from: '2025-04-02', to: '2025-04-03' });
    assert.deepEqual(ledger.summary, { debitPaise: 0, creditPaise: 7360, openingPaise: 11800, closingPaise: 4440 });
    assert.deepEqual(ledger.rows.map(row => row.balancePaise), [6800, 4440]);
    const inactive = await account({ view: 'ledger', from: '2025-04-09' });
    assert.equal(inactive.total, 0);
    assert.equal(inactive.summary.closingPaise, 6800);
    const gst = await account({ view: 'gst', to: '2025-04-02' });
    assert.equal(gst.total, 1);
    assert.equal(gst.rows[0].hsn, '6806');
    assert.equal(gst.summary.taxablePaise, 8000);
    assert.equal(gst.summary.taxPaise, 1440);
    assert.equal((await account({ view: 'gst' })).summary.taxPaise, 1800);
    const journal = await account({ view: 'journal' });
    const trial = await account({ view: 'trial' });
    assert.deepEqual(journal.summary, { debitPaise: 21520, creditPaise: 21520 });
    assert.deepEqual(trial.summary, journal.summary);
    assert.equal(trial.rows.find(row => row.account === 'RECEIVABLES').balancePaise, 6800);

    const third = id();
    await SalesVoucher.collection.insertMany(Array.from({ length: 51 }, (_, n) => ({
      ...invoice, _id: id(), customerId: third, number: 'P-' + n, requestId: 'P-' + n,
    })));
    const page = await report({ view: 'ledger', customerId: third, page: '2' });
    assert.equal(page.total, 51);
    assert.equal(page.rows.length, 1);
    assert.equal(page.rows[0].balancePaise, 51 * 11800);
    assert.equal(page.summary.debitPaise, 51 * 11800);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
