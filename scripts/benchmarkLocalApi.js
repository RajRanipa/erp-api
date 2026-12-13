// HTTP benchmark for the isolated local test replica set only. No dotenv,
// production URI, external deliveries, or background workers are used.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import cookieParser from 'cookie-parser';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { apiContext } from '../middleware/apiMiddleware.js';
import { expressErrorHandler } from '../utils/errorHandler.js';
import campaignRoutes from '../routes/campaignRoutes.js';
import dispatchRoutes from '../routes/dispatchRoutes.js';
import inventoryRoutes from '../routes/inventoryRoutes.js';
import itemMasterRoutes from '../routes/itemMasterRoutes.js';
import manufacturingRoutes from '../routes/manufacturingRoutes.js';
import permissionsRoutes from '../routes/permissionsRoute.js';
import procurementRoutes from '../routes/procurementRoutes.js';
import salesOrderRoutes from '../routes/salesOrderRoutes.js';
import { ensureCompanyRoles, syncPermissionCatalog } from '../services/accessControlService.js';

const id = () => new mongoose.Types.ObjectId();
const dbName = `orient_http_benchmark_${id()}`;
const samples = Number(process.argv[2] || 20);
assert.ok(Number.isInteger(samples) && samples >= 5 && samples <= 100, 'Pass 5–100 samples');
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.AUTH_CONTEXT_CACHE_TTL_MS = '30000';
const dataCommands = new Set([
  'find', 'getMore', 'aggregate', 'count', 'distinct', 'insert', 'update', 'delete', 'findAndModify', 'bulkWrite',
]);
const writeCommands = new Set(['insert', 'update', 'delete', 'findAndModify', 'bulkWrite']);
const reportDate = '2026-12-13';

async function seed() {
  const db = mongoose.connection.db;
  const companyId = id();
  const classId = id();
  const familyId = id();
  const warehouseId = id();
  const campaignId = id();
  const userId = id();
  const supplierId = id();
  const recipeId = id();
  const attributeId = id();
  const base = new Date(`${reportDate}T03:00:00Z`).getTime();
  const at = i => new Date(base + i * 1000);
  const insert = (name, docs) => db.collection(name).insertMany(docs);
  await mongoose.models.Permission.init();
  const [owner] = await ensureCompanyRoles(companyId);
  await Promise.all([
    insert('companies', [{ _id: companyId, companyName: 'Synthetic ERP' }]),
    insert('users', [{ _id: userId, companyId, email: 'benchmark@example.invalid', status: 'active', isVerified: true }]),
    insert('memberships', [{ userId, companyId, roleId: owner._id, status: 'active', accessVersion: 0 }]),
    insert('itemclasses', [{ _id: classId, companyId, code: 'FINISHED_GOOD', status: 'active', name: 'Finished goods' }]),
    insert('itemfamilies', [{ _id: familyId, companyId, itemClassId: classId, code: 'BLANKET', status: 'active', name: 'Blanket' }]),
    insert('warehouses', [{ _id: warehouseId, companyId, code: 'MAIN', status: 'active', name: 'Main' }]),
    insert('campaigns', [{ _id: campaignId, companyId, name: 'Synthetic campaign', active: true, status: 'RUNNING', startDate: reportDate }]),
    insert('parties', [{ _id: supplierId, companyId, code: 'BENCH', name: 'Synthetic supplier', roles: ['SUPPLIER'], status: 'active' }]),
    insert('manufacturingrecipes', [{ _id: recipeId, companyId, code: 'BENCH', name: 'Synthetic recipe', status: 'ACTIVE', revision: 1 }]),
  ]);
  const items = Array.from({ length: 240 }, (_, i) => ({
    _id: id(), companyId, itemClassId: classId, familyId, sku: `BLANKET-${i}`, name: `Blanket ${i}`,
    status: 'active', baseUom: 'roll', catchUom: 'kg', catchMode: 'MEASURED',
    description: 'Synthetic item detail. '.repeat(20), attributeFingerprint: `bench-${i}`,
    attributes: [{ attributeId, code: 'classification_temperature', dataType: 'select', displayValue: '1260°C', normalizedValue: '1260' }],
    trackingPolicy: { lotTracked: true, serialTracked: true }, capabilities: { inventory: true, sellable: true },
    searchTokens: ['blanket', '1260'], statusHistory: Array.from({ length: 5 }, () => ({ to: 'active', reason: 'Synthetic workflow event', at: at(i) })),
  }));
  await insert('itemmasters', items);
  const lots = Array.from({ length: 3000 }, (_, i) => ({
    _id: id(), companyId, itemId: items[i % items.length]._id, warehouseId, lotNo: `LOT-${i}`,
    qualityStatus: 'AVAILABLE', processStatus: 'AVAILABLE', packingKey: 'UNPACKED', packingLabel: 'Unpacked', receivedAt: at(i),
  }));
  const orders = Array.from({ length: 120 }, (_, i) => ({
    companyId, outputItemId: items[i]._id, recipeId, orderNo: `MO-BENCH-${i}`, outputUom: 'roll', plannedQuantity: 50,
    actualOutputQuantity: 16, outputWarehouseId: warehouseId, sourceWarehouseId: warehouseId, createdAt: at(i), status: 'RELEASED',
    materials: Array.from({ length: 12 }, (_, j) => ({ itemId: items[(i + j) % items.length]._id, plannedQuantity: 3, uom: 'roll' })),
    outputLotIds: [lots[i]._id],
  }));
  await Promise.all([
    insert('inventorylots', lots),
    insert('inventorybalances', lots.map((row, i) => ({
      companyId, itemId: row.itemId, warehouseId, lotId: row._id, qualityStatus: 'AVAILABLE', processStatus: 'AVAILABLE',
      baseUom: 'roll', onHand: i % 5 ? 1 : 0, available: i % 5 ? 1 : 0, updatedAt: at(i),
    }))),
    insert('inventoryserials', lots.map((row, i) => ({
      companyId, itemId: row.itemId, lotId: row._id, warehouseId, campaignId, serialNo: `SYNTHETIC-${i}`,
      qualityStatus: 'AVAILABLE', state: 'AVAILABLE', manufacturedAt: at(i), createdAt: at(i),
    }))),
    insert('inventorycostbalances', items.map(item => ({ companyId, itemId: item._id, quantity: 10, inventoryValue: 500 }))),
    insert('productionblanketrolls', lots.map((row, i) => ({
      companyId, campaign: campaignId, gatewayId: 'BENCH', recordId: `ROLL-${i}`, itemId: row.itemId,
      scaleNo: 1, at: at(i), weightKg: 4 + (i % 7) / 10, statusOk: i % 5 > 0, productCode: 1,
      temperatureValue: 1260, densityValue: 128, sizeCode: 1, inventoryStatus: 'POSTED',
    }))),
    insert('productionorders', orders),
    insert('dispatchorders', orders.map((row, i) => ({
      companyId, warehouseId, assignedTo: userId, createdBy: userId, reference: `LOAD-${i}`,
      vehicleNo: 'SYNTHETIC', status: 'ASSIGNED', createdAt: row.createdAt,
      lines: row.materials.map((material, j) => ({ itemId: material.itemId, quantity: 3, sku: `SKU-${j}`, name: `Synthetic roll ${j}`, lotNo: 'LOT-BENCH' })),
      scans: Array.from({ length: 8 }, (_, j) => ({ serialNo: `SERIAL-${i}-${j}` })),
    }))),
    insert('purchaseorders', orders.map((row, i) => ({
      companyId, supplierId, warehouseId, orderDate: at(i), poNumber: `PO-BENCH-${i}`,
      currency: 'INR', totals: { grandTotal: 2000 }, status: 'APPROVED', lines: row.materials,
    }))),
  ]);
  return { token: jwt.sign({ userId, companyId }, process.env.JWT_ACCESS_SECRET), campaignId };
}

let server;
let connected = false;
try {
  await mongoose.connect(`mongodb://127.0.0.1:28149/${dbName}?replicaSet=orient_dispatch_test`, {
    monitorCommands: true, serverSelectionTimeoutMS: 5000,
  });
  connected = true;
  const fixture = await seed();
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  const app = express();
  app.use(apiContext, cookieParser());
  for (const [path, routes] of Object.entries({
    campaigns: campaignRoutes, dispatch: dispatchRoutes, inventory: inventoryRoutes, 'item-master': itemMasterRoutes,
    manufacturing: manufacturingRoutes, permissions: permissionsRoutes, procurement: procurementRoutes, 'sales-orders': salesOrderRoutes,
  })) app.use(`/api/${path}`, routes);
  app.use(expressErrorHandler);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const events = [];
  mongoose.connection.getClient().on('commandStarted', event => {
    if (event.databaseName === dbName && dataCommands.has(event.commandName)) events.push(event.commandName);
  });
  // A second startup against the same catalog should neither rewrite definitions nor count them.
  await syncPermissionCatalog({ count: false });
  assert.deepEqual(events, ['find']);

  async function request(path) {
    events.length = 0;
    const start = performance.now();
    const res = await fetch(`${url}${path}`, { headers: { cookie: `accessToken=${fixture.token}` } });
    const body = await res.text();
    const elapsed = performance.now() - start;
    assert.equal(res.status, 200, `${path}: ${body.slice(0, 350)}`);
    assert.ok(res.headers.get('server-timing')?.includes('app;dur='));
    const response = JSON.parse(body);
    const bytes = Buffer.byteLength(body);
    return { elapsed, response, bytes, commands: events.length, writes: events.filter(command => writeCommands.has(command)).length };
  }

  const campaign = `/api/campaigns/${fixture.campaignId}`;
  const profile = [
    ['Permissions', '/api/permissions'],
    ['Item Master legacy', '/api/item-master/items?limit=100'],
    ['Item Master compact', '/api/item-master/items?limit=100&view=catalog'],
    ['Item picker', '/api/item-master/items?limit=35&view=picker&searchMode=picker&search=blanket+1260'],
    ['Stock by lot legacy', '/api/inventory/stock?limit=50'],
    ['Stock by lot compact', '/api/inventory/stock?limit=50&view=packing-options'],
    ['Stock dashboard compact', '/api/inventory/stock?limit=50&view=control'],
    ['Stock search', '/api/inventory/stock?limit=50&search=blanket+1260'],
    ['Serial registry legacy', `/api/inventory/serials?limit=50&date=${reportDate}`],
    ['Serial registry compact', `/api/inventory/serials?limit=50&date=${reportDate}&view=registry`],
    ['Inventory summary', '/api/inventory/summary'],
    ['Campaign records', `${campaign}/production-records?date=${reportDate}&shift=DAY&page=5&limit=50`],
    ['Campaign summary', `${campaign}/production-report?date=${reportDate}&shift=DAY`],
    ['Purchase orders legacy', '/api/procurement/orders?limit=25'],
    ['Purchase orders compact', '/api/procurement/orders?limit=25&view=summary'],
    ['Production orders legacy', '/api/manufacturing/orders?status=RELEASED'],
    ['Production orders compact', '/api/manufacturing/orders?status=RELEASED&view=summary'],
    ['Dispatch orders legacy', '/api/dispatch/orders'],
    ['Dispatch orders compact', '/api/dispatch/orders?view=summary'],
  ];
  const routes = new Map(profile);
  const table = [];
  const observations = new Map();
  const percentile = (values, p) => values.slice().sort((a, b) => a - b)[Math.ceil(p * values.length) - 1];
  for (const [name, path] of routes) {
    for (let i = 0; i < 3; i += 1) await request(path);
    const runs = [];
    for (let i = 0; i < samples; i += 1) runs.push(await request(path));
    observations.set(name, runs[0]);
    table.push({ route: name, p50_ms: +percentile(runs.map(r => r.elapsed), 0.5).toFixed(2),
      p95_ms: +percentile(runs.map(r => r.elapsed), 0.95).toFixed(2),
      response_bytes: runs[0].bytes, mongo_commands: runs[0].commands });
  }
  assert.equal(observations.get('Permissions').writes, 0);
  assert.ok(observations.get('Permissions').response.data.permissions.length > 0);
  assert.equal(observations.get('Campaign records').response.data.records.length, 50);
  for (const group of ['Item Master', 'Stock by lot', 'Stock dashboard', 'Serial registry', 'Purchase orders', 'Production orders', 'Dispatch orders']) {
    const full = observations.get(`${group === 'Stock dashboard' ? 'Stock by lot' : group} legacy`);
    const compact = observations.get(`${group} compact`);
    const pick = (fullValue, compactValue) => {
      if (Array.isArray(compactValue)) return compactValue.map((value, i) => pick(fullValue[i], value));
      if (compactValue && typeof compactValue === 'object') return Object.fromEntries(
        Object.entries(compactValue).map(([key, value]) => [key, pick(fullValue[key], value)]),
      );
      return fullValue;
    };
    assert.equal(full.response.data.length, compact.response.data.length);
    assert.deepEqual(compact.response.meta, full.response.meta);
    assert.deepEqual(compact.response.data, pick(full.response.data, compact.response.data));
    assert.ok(compact.bytes < full.bytes, `${group} compact view must transfer less data`);
  }
  console.log(`Local HTTP benchmark: ${samples} warm samples, 240 items, 3,000 stock/serial/roll records, 120 orders`);
  console.table(table);
} finally {
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  // The URI is fixed to a local test replica and the database name is generated above.
  if (connected && mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
}
