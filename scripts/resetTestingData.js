import { spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import mongoose from 'mongoose';

const collections = Object.freeze([
  'itemmasters', 'manufacturingrecipes', 'itempackingoptions', 'productionorders',
  'inventorybalances', 'inventorycostbalances', 'inventorylots',
  'inventoryserials', 'inventorytransactions', 'productionblanketrolls',
  'blanketqualityholds', 'blanketstockactions', 'approvedpackingbatches', 'choppingbatches',
  'gatewayingestbatches', 'campaigns', 'campaignoperationentries', 'furnacefeeds', 'goodsreceipts', 'purchaseorders',
  'purchaseinvoices', 'purchasereturns', 'documentsequences',
  'salesorders', 'dispatchorders', 'dispatchserialclaims', 'salesvouchers', 'salesbooks', 'salessubmissions',
  'mobilepushevents', 'operationsalerts', 'inventoryalertchecks',
  // Also clear retained legacy business records, if this local copy has them.
  'items', 'categories', 'producttypes', 'temperatures', 'densities', 'dimensions',
  'rawmaterials', 'packingmaterials', 'products', 'boms', 'inventorymoves',
  'inventoryledgers', 'inventorysnapshots', 'inventoryreservationevents',
  'batches', 'gatewaycodemaps', 'inventorybalancev2', 'inventorylotv2',
  'inventoryserialv2', 'inventorytransactionv2', 'manufacturingrecipev2', 'productionorderv2',
]);
const preserved = [
  'companies', 'users', 'memberships', 'roles', 'permissions', 'invites',
  'warehouse and partner setup', 'item classes, families and attribute definitions',
  'user audit, login sessions and device preferences',
];

try {
  // Do not load .env or accept MONGO_URI: it frequently points to Atlas.
  const uri = process.env.MONGO_RESET_URI || '';
  const match = uri.match(/^mongodb:\/\/127\.0\.0\.1:(\d{4,5})\/(orient_(?:local|reset|test)_[a-z0-9_]+)(?:\?replicaSet=[a-zA-Z0-9_-]+)?$/);
  if (!match || Number(match[1]) > 65535) {
    throw new Error('Set MONGO_RESET_URI to a dedicated loopback database named orient_local_*, orient_reset_* or orient_test_*. Production and .env URLs are not allowed.');
  }
  const [, , database] = match;
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const backup = args.find(arg => arg.startsWith('--backup='))?.slice(9);
  const confirmation = args.find(arg => arg.startsWith('--confirm='))?.slice(10);
  if (args.some(arg => arg !== '--apply' && !/^--(?:backup|confirm)=/.test(arg))
    || (apply && (confirmation !== database || !backup || !isAbsolute(backup)))) {
    throw new Error('Preview: npm run reset:testing-data. Apply: add -- --apply --confirm=<exact database> --backup=<new absolute archive path>.');
  }
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, directConnection: true,
    serverSelectionTimeoutMS: 5000 });
  const db = mongoose.connection.db;
  if (db.databaseName !== database) throw new Error('Connected to an unexpected database.');
  const existing = (await db.listCollections({}, { nameOnly: true }).toArray()).map(row => row.name);
  const targets = existing.filter(name => collections.includes(name) || /^inventorysnapshots_backup_[a-z0-9_-]+$/i.test(name)).sort();
  const counts = Object.fromEntries(await Promise.all(targets.map(async name => [
    name, await db.collection(name).countDocuments(),
  ])));
  if (!apply) {
    console.log(JSON.stringify({ mode: 'preview', database, recordsToDelete: counts, preserved }, null, 2));
  } else {
    const hello = await db.admin().command({ hello: 1 });
    if (!hello.setName || !hello.isWritablePrimary) throw new Error('Apply requires a local replica set primary for an all-or-nothing reset.');
    const archive = openSync(backup, 'wx', 0o600);
    try {
      const dump = spawnSync('mongodump', ['--uri', uri + (uri.includes('?') ? '&' : '?') + 'directConnection=true',
        '--archive', '--gzip', '--quiet'], { stdio: ['ignore', archive, 'pipe'] });
      if (dump.error || dump.status !== 0) throw new Error('Backup failed. No data was deleted.');
    } finally {
      closeSync(archive);
    }
    const session = await mongoose.startSession();
    const deleted = {};
    try {
      await session.withTransaction(async () => {
        for (const name of targets) {
          const result = await db.collection(name).deleteMany({}, { session });
          deleted[name] = result.deletedCount;
        }
      });
    } finally {
      await session.endSession();
    }
    console.log(JSON.stringify({ mode: 'applied', database, backup, deleted, preserved }, null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
