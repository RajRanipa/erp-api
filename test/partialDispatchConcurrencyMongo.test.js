import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import DispatchOrder from '../models/DispatchOrder.js';
import ItemMaster from '../models/ItemMaster.js';
import Membership from '../models/Membership.js';
import Party from '../models/Party.js';
import Role from '../models/Role.js';
import SalesOrder from '../models/SalesOrder.js';
import User from '../models/User.js';
import Warehouse from '../models/Warehouse.js';
import { cancelDispatch } from '../services/dispatchService.js';
import { assignSalesDispatch, cancelSalesOrder, getSalesOrder } from '../services/salesOrderService.js';

test('concurrent explicit trucks cannot over-allocate; cancelling one frees only its quantity', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 45000,
}, async () => {
  const id = () => new mongoose.Types.ObjectId();
  const companyId = id(), userId = id(), warehouseId = id(), customerId = id(), itemId = id(), roleId = id();
  await mongoose.connect('mongodb://127.0.0.1:28149/orient_split_race_' + companyId + '?replicaSet=orient_dispatch_test',
    { serverSelectionTimeoutMS: 5000 });
  try {
    await Promise.all([SalesOrder.init(), DispatchOrder.init()]);
    await User.collection.insertOne({ _id: userId, email: 'loader@example.test', status: 'active', isVerified: true });
    await Role.collection.insertOne({ _id: roleId, companyId, key: 'loader', status: 'active', permissions: ['dispatch:execute'] });
    await Membership.collection.insertOne({ companyId, userId, roleId, status: 'active' });
    await Warehouse.collection.insertOne({ _id: warehouseId, companyId, code: 'TEST', status: 'active' });
    await Party.collection.insertOne({ _id: customerId, companyId, name: 'Example Customer', roles: ['CUSTOMER'], status: 'active' });
    await ItemMaster.collection.insertOne({ _id: itemId, companyId, name: 'Blanket', sku: 'B', status: 'active', baseUom: 'roll',
      capabilities: { inventory: true, sellable: true }, trackingPolicy: { serialTracked: true } });
    const sale = await SalesOrder.create({ companyId, number: 'SO-RACE', customerId, customerName: 'Example Customer', createdBy: userId,
      lines: [{ itemId, baseUom: 'roll', quantity: 300, serialTracked: true }] });
    const actor = { companyId: String(companyId), userId: String(userId) }, saleId = String(sale._id);
    const input = quantity => ({ clientId: String(id()), warehouseId: String(warehouseId), assignedTo: String(userId),
      vehicleNo: 'TRUCK', lines: [{ lineIndex: 0, quantity }] });
    const assign = data => assignSalesDispatch(actor, saleId, data);
    const progress = async () => (await getSalesOrder(actor, saleId, true)).lines[0];
    const raced = await Promise.allSettled([assign(input(180)), assign(input(180))]);
    assert.equal(raced.filter(row => row.status === 'fulfilled').length, 1);
    assert.equal(raced.find(row => row.status === 'rejected').reason.code, 'SALES_DISPATCH_QUANTITY_EXCEEDED');
    const first = raced.find(row => row.status === 'fulfilled').value;
    const secondInput = input(120);
    const duplicates = await Promise.all([assign(secondInput), assign(secondInput)]);
    assert.equal(String(duplicates[0]._id), String(duplicates[1]._id));
    assert.equal(await DispatchOrder.countDocuments({ salesOrderId: sale._id }), 2);
    assert.equal((await progress()).assignableQuantity, 0);
    await assert.rejects(assign({ ...secondInput, lines: [{ lineIndex: 0, quantity: 1 }] }), { code: 'DISPATCH_CONFLICT' });
    await cancelDispatch(actor, String(first._id));
    assert.equal((await progress()).assignableQuantity, 180);
    assert.equal((await progress()).assignedQuantity, 120);
    await assert.rejects(cancelSalesOrder(actor, saleId), { code: 'SALES_ORDER_NOT_CANCELLABLE' });
    await cancelDispatch(actor, String(duplicates[0]._id));
    assert.equal((await progress()).assignableQuantity, 300);
    await assert.rejects(assign(secondInput), { code: 'SALES_DISPATCH_CANCELLED' });
    await cancelSalesOrder(actor, saleId);
    assert.equal((await getSalesOrder(actor, saleId, true)).status, 'CANCELLED');
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
