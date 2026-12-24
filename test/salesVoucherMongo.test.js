import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import SalesVoucher, { SalesBook } from '../models/SalesVoucher.js';
import Company from '../models/Company.js';
import ItemMaster from '../models/ItemMaster.js';
import Party from '../models/Party.js';
import SalesOrder from '../models/SalesOrder.js';
import DispatchOrder from '../models/DispatchOrder.js';
import InventoryTransaction from '../models/InventoryTransaction.js';
import DocumentSequence from '../models/DocumentSequence.js';
import { previewSales, postSales, closeSalesPeriod, salesDetail, linkSalesDispatch } from '../services/salesVoucherService.js';
import { salesReport } from '../services/salesReports.js';

const oid = () => new mongoose.Types.ObjectId();
const hex = () => String(oid());
test('invoice lifecycle, linked inventory, retries, journals and company boundaries', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 30000,
}, async () => {
  await mongoose.connect('mongodb://127.0.0.1:28149/sales_test_' + hex() + '?replicaSet=orient_dispatch_test', { serverSelectionTimeoutMS: 5000 });
  try {
    await Promise.all([SalesVoucher.init(), SalesBook.init(), DocumentSequence.init(), DispatchOrder.init()]);
    const companyId = oid(), userId = oid(), customerId = oid(), itemId = oid(), dispatchId = oid(), warehouseId = oid();
    const actor = { companyId: String(companyId), userId: String(userId) };
    await Company.collection.insertOne({ _id: companyId, companyName: 'Seller', currency: 'INR', taxInfo: { gstNumber: '24ABCDE1234F1Z1' },
      address: { street: 'Seller Road', city: 'Ahmedabad', state: 'Gujarat', postalCode: '380001', country: 'India' } });
    await Party.collection.insertOne({ _id: customerId, companyId, roles: ['CUSTOMER'], status: 'active', name: 'Customer', currency: 'INR',
      addresses: { primaryAddress: { country: 'India', line1: 'West road', pincode: '380001', city: 'Ahmedabad', state: 'Gujarat' } },
      taxProfile: { isTaxRegistered: true, taxIdType: 'GSTIN', taxId: '24ABCDE1234F2Z2' } });
    await ItemMaster.collection.insertOne({ _id: itemId, companyId, name: 'Blanket', baseUom: 'roll', sku: 'SKU', status: 'active',
      capabilities: { inventory: true, sellable: true }, trackingPolicy: { serialTracked: true } });
    const sale = { kind: 'INVOICE', requestId: hex(), customerId: String(customerId), billFirst: true, placeOfSupply: '24',
      date: '2025-04-01', dueDate: '2025-04-30', paymentMode: 'CREDIT',
      lines: [{ itemId: String(itemId), description: 'Blanket', hsn: '6806', quantity: '2', unit: 'roll', rate: '100', gstRate: 18 }] };
    async function preview(input) {
      return { ...input, previewToken: (await previewSales(actor, input)).previewToken };
    }
    async function post(input) { return postSales(actor, await preview({ ...input, requestId: hex() })); }
    await assert.rejects(preview({ ...sale, lines: [{ ...sale.lines[0], quantity: 1.5 }] }), /whole/);
    await assert.rejects(preview({ ...sale, lines: [{ ...sale.lines[0], unit: 'kg' }] }), /unit/);
    const approved = await preview(sale);
    await assert.rejects(postSales(actor, { ...approved, notes: 'changed' }), { statusCode: 409 });
    const [issued, replay] = await Promise.all([postSales(actor, approved), postSales(actor, approved)]);
    assert.equal(issued.number, 'SI/2526/000001');
    assert.equal(String(issued._id), String(replay._id));
    await assert.rejects(postSales(actor, { ...approved, reference: 'tampered' }), { statusCode: 409 });
    assert.equal(await InventoryTransaction.countDocuments({}), 0);
    const invoiceId = String(issued._id);
    const details = () => salesDetail(actor, invoiceId);
    assert.equal((await details()).balancePaise, 23600);
    assert.equal((await salesReport(actor, { view: 'pending' })).total, 1);
    await assert.rejects(salesDetail({ ...actor, companyId: hex() }, invoiceId), { statusCode: 404 });
    await assert.rejects(linkSalesDispatch(actor, invoiceId, String(dispatchId)));
    const salesOrderId = oid(), txId = oid();
    await SalesOrder.collection.insertOne({ _id: salesOrderId, dispatchOrderId: dispatchId, companyId, customerId });
    await DispatchOrder.collection.insertOne({ _id: dispatchId, companyId, warehouseId, salesOrderId, status: 'COMPLETED',
      reference: 'D1', transactionIds: [txId], lines: [{ itemId, name: 'Blanket', quantity: 2, baseUom: 'roll' }] });
    await InventoryTransaction.collection.insertOne({ _id: txId, companyId, status: 'POSTED', type: 'ISSUE', referenceType: 'DISPATCH_ORDER',
      referenceId: String(dispatchId), entries: [{ direction: 'OUT', itemId, warehouseId, quantity: 2, baseUom: 'roll' }] });
    const billed = { ...sale, billFirst: false, dispatchId: String(dispatchId), requestId: hex() };
    assert.equal((await previewSales(actor, billed)).matches[0].number, issued.number);
    await assert.rejects(post(billed), /matching invoices/);
    await linkSalesDispatch(actor, invoiceId, String(dispatchId));
    await linkSalesDispatch(actor, invoiceId, String(dispatchId));
    assert.equal((await details()).dispatchReference, 'D1');
    assert.equal((await salesReport(actor, { view: 'pending' })).total, 0);
    await assert.rejects(preview(billed), { statusCode: 409 });
    const common = { invoiceId, date: sale.date };
    const payment = { ...common, kind: 'RECEIPT', paymentMode: 'BANK', reference: 'ABC1', amount: '200' };
    const competing = await Promise.all([1, 2].map(() => preview({ ...payment, requestId: hex() })));
    const results = await Promise.allSettled(competing.map(body => postSales(actor, body)));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal((await details()).balancePaise, 3600);
    const note = { ...common, kind: 'CREDIT_NOTE', notes: 'Price correction', lines: [{ lineIndex: 0, rate: 25, quantity: 2 }] };
    await post(note);
    assert.equal((await details()).balancePaise, -2300);
    await assert.rejects(post({ ...note, lines: [{ lineIndex: 0, rate: 200, quantity: 1 }] }));
    await post({ ...common, kind: 'REFUND', amount: '23', paymentMode: 'CASH' });
    assert.equal((await details()).balancePaise, 0);
    const debit = await post({ ...note, kind: 'DEBIT_NOTE' });
    assert.equal((await details()).balancePaise, 5900);
    const reverse = v => post({ reversalOf: String(v), date: sale.date, kind: 'REVERSAL', notes: 'Correction' });
    await assert.rejects(reverse(invoiceId));
    await reverse(debit._id);
    await assert.rejects(reverse(debit._id));
    assert.equal((await details()).balancePaise, 0);
    await post({ ...note, lines: [{ lineIndex: 0, full: true }] });
    assert.equal((await details()).balancePaise, -17700);
    const active = (await details()).related.filter(r => !r.reversedById && r.kind !== 'REVERSAL');
    for (const row of active.reverse()) await reverse(row._id);
    await reverse(invoiceId);
    assert.equal((await details()).balancePaise, 0);
    assert.equal((await salesReport(actor, {})).summary.totalPaise, 0);
    await assert.rejects(preview({ ...billed, lines: [{ ...sale.lines[0], quantity: 3 }] }));
    await post(billed);
    assert.equal(await InventoryTransaction.countDocuments({}), 1);
    const service = { ...sale, date: '2025-03-31', paymentMode: 'CASH', placeOfSupply: '27', billFirst: false,
      lines: [{ description: 'Consultation', unit: 'hour', quantity: 1, hsn: '998311', rate: 118, gstRate: 18 }], taxInclusive: true };
    const cash = await post(service);
    assert.equal(cash.number, 'SI/2425/000001');
    const cashDetail = await salesDetail(actor, String(cash._id));
    assert.equal(cashDetail.balancePaise, 0);
    assert.equal(cashDetail.totals.igstPaise, 1800);
    assert.ok(cashDetail.journal.some(row => row.account === 'CASH' && row.debitPaise === 11800));
    await closeSalesPeriod(actor, sale.date);
    await assert.rejects(post(service), /closed/);
    await assert.rejects(SalesVoucher.updateOne({ _id: issued._id }, { number: 'BAD' }), /immutable/);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
