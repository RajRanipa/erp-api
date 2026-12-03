import 'dotenv/config';
import mongoose from 'mongoose';
import Company from '../models/Company.js';
import { ensureCompanyRoles, syncPermissionCatalog } from '../services/accessControlService.js';

const mongoUri = process.env.MONGO_URI
  || process.env.MONGODB_URI
  || 'mongodb://127.0.0.1:27017/orient-erp';

try {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && !/^--company=[a-f\d]{24}$/i.test(args[0]))) {
    throw new Error('Usage: npm run sync:permissions -- [--company=<company ObjectId>]');
  }
  const companyId = args[0]?.slice('--company='.length);
  await mongoose.connect(mongoUri, { autoIndex: true });
  if (companyId) {
    if (!await Company.exists({ _id: companyId })) throw new Error('Company does not exist in the selected database');
    const roles = await ensureCompanyRoles(companyId);
    console.log(JSON.stringify({ status: 'ok', companyId, activeRoles: roles.map(role => role.key) }, null, 2));
  } else {
    const count = await syncPermissionCatalog();
    console.log(JSON.stringify({ status: 'ok', permissionDefinitions: count }, null, 2));
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}

