import 'dotenv/config';
import mongoose from 'mongoose';
import Company from '../models/Company.js';
import DocumentSequence from '../models/DocumentSequence.js';
import GoodsReceipt from '../models/GoodsReceipt.js';
import Permission from '../models/Permission.js';
import PurchaseInvoice from '../models/PurchaseInvoice.js';
import PurchaseOrder from '../models/PurchaseOrder.js';
import PurchaseReturn from '../models/PurchaseReturn.js';
import Role from '../models/Role.js';
import {
  PERMISSION_CATALOG,
} from '../config/permissionCatalog.js';
import { syncPermissionCatalog } from '../services/accessControlService.js';

const APPLY = process.argv.includes('--apply');
const mongoUri = process.env.MONGO_URI
  || process.env.MONGODB_URI
  || 'mongodb://127.0.0.1:27017/orient-erp';
const procurementDefinitions = PERMISSION_CATALOG.filter(
  permission => permission.module === 'procurement',
);
const procurementKeys = new Set(procurementDefinitions.map(permission => permission.key));

const report = {
  mode: APPLY ? 'APPLY' : 'AUDIT',
  companies: 0,
  permissionDefinitions: procurementDefinitions.length,
  missingPermissionDefinitions: 0,
  rolesScanned: 0,
  rolesNeedingGrants: 0,
  grantsPlanned: 0,
  rolesUpdated: 0,
  membershipSessionsToRefresh: 0,
  membershipSessionsRefreshed: 0,
  indexesEnsured: 0,
  blockers: [],
};

try {
  await mongoose.connect(mongoUri, { autoIndex: false });
  const migrationState = mongoose.connection.db.collection('systemmigrations');
  const [companies, existingPermissions, roles] = await Promise.all([
    Company.find({}).select('_id').lean(),
    Permission.find({ key: { $in: [...procurementKeys] }, status: 'active' })
      .select('key')
      .lean(),
    Role.find({ status: 'active' })
      .select('_id companyId key permissions')
      .lean(),
  ]);
  report.companies = companies.length;
  report.missingPermissionDefinitions = Math.max(
    0,
    procurementDefinitions.length - existingPermissions.length,
  );
  report.rolesScanned = roles.length;
  if (APPLY) {
    // Provision permission definitions and indexes, never grants to company roles.
    await syncPermissionCatalog();
    const models = [
      DocumentSequence,
      PurchaseOrder,
      GoodsReceipt,
      PurchaseReturn,
      PurchaseInvoice,
    ];
    for (const Model of models) {
      await Model.createIndexes();
      report.indexesEnsured += 1;
    }
    await migrationState.updateOne(
      { _id: 'procurement-module-v1' },
      {
        $set: {
          completedAt: new Date(),
          permissionDefinitions: procurementDefinitions.length,
          rolesUpdated: report.rolesUpdated,
        },
      },
      { upsert: true },
    );
  }

  console.log(JSON.stringify(report, null, 2));
  if (report.blockers.length) process.exitCode = 2;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
