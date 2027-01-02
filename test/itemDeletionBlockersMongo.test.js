import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import ItemMaster from '../models/ItemMaster.js';
import SalesOrder from '../models/SalesOrder.js';
import DispatchOrder from '../models/DispatchOrder.js';
import SalesVoucher from '../models/SalesVoucher.js';
import PurchaseOrder from '../models/PurchaseOrder.js';
import GoodsReceipt from '../models/GoodsReceipt.js';
import PurchaseInvoice from '../models/PurchaseInvoice.js';
import PurchaseReturn from '../models/PurchaseReturn.js';
import { assessItemMasterDeletion, deleteItemMaster } from '../services/itemMasterService.js';

test('deletion names the actual commercial documents, rechecks at delete, and never includes other companies', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
}, async () => {
  const id = () => new mongoose.Types.ObjectId();
  const companyId = id(), itemId = id(), sku = 'TEST-DELETE';
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_deletion_test_${id()}?replicaSet=orient_dispatch_test`);
  try {
    await ItemMaster.collection.insertOne({ _id: itemId, companyId, sku, status: 'archived' });
    await SalesOrder.collection.insertOne({ companyId: id(), number: 'PRIVATE-OTHER-COMPANY', lines: [{ itemId }] });
    assert.equal((await assessItemMasterDeletion(companyId, itemId)).allowed, true);
    const refs = [
      [SalesOrder, 'number', 'SO-123', 'SALES_ORDERS', { lines: [{ itemId: id(), packingItemId: itemId }] }],
      [DispatchOrder, 'reference', 'TRUCK-123', 'DISPATCH_ORDERS', { scans: [{ itemId }] }],
      [SalesVoucher, 'number', 'INV-123', 'SALES_VOUCHERS'],
      [PurchaseOrder, 'poNumber', 'PO-123', 'PURCHASE_ORDERS'],
      [GoodsReceipt, 'grnNumber', 'GRN-123', 'GOODS_RECEIPTS'],
      [PurchaseInvoice, 'invoiceNumber', 'BILL-123', 'PURCHASE_INVOICES', { variances: [{ itemId }] }],
      [PurchaseReturn, 'returnNumber', 'PR-123', 'PURCHASE_RETURNS'],
    ];
    for (const [model, field, number, , data] of refs) {
      await model.collection.insertOne({ companyId, [field]: number, ...(data || { lines: [{ itemId }] }) });
    }
    const { blockers, allowed } = await assessItemMasterDeletion(companyId, itemId);
    assert.equal(allowed, false);
    assert.equal(blockers.length, refs.length);
    for (const [, , number, code] of refs) {
      const { count, documents: [doc] } = blockers.find(blocker => blocker.code === code);
      assert.equal(count, 1);
      assert.equal(doc.number, number);
      assert.ok(doc.href.endsWith('/' + doc.id));
    }
    await PurchaseOrder.collection.insertMany(Array.from({ length: 5 }, (_, i) =>
      ({ companyId, poNumber: 'MORE-' + i, lines: [{ itemId }] })));
    await assert.rejects(deleteItemMaster(companyId, itemId, sku), error => {
      const po = error.details?.blockers?.find(blocker => blocker.code === 'PURCHASE_ORDERS');
      return error.code === 'ITEM_DELETE_BLOCKED' && po?.count === 6 && po.documents.length === 5;
    });
    assert.ok(await ItemMaster.exists({ _id: itemId }));
  } finally {
    await mongoose.disconnect();
  }
});
