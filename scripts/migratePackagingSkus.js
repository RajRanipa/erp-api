import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import Company from '../models/Company.js';
import ItemClass from '../models/ItemClass.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import { buildPackagingSku } from '../services/packagingSku.js';
import { itemSearchFields } from '../services/itemMasterService.js';

function skuForSavedItem(familyCode, attributes) {
  const specs = Object.fromEntries(attributes.map(attribute => [
    attribute.code, attribute.normalizedValue ?? attribute.valueNumber ?? attribute.valueString,
  ]));
  if (familyCode === 'WOVEN_BAG' && (!specs.bag_width_in || !specs.bag_length_in)
    && (specs.width || specs.length)) {
    throw new Error('Confirm the woven bag width and length in inches. The saved dimensions use the legacy millimetre fields.');
  }
  for (const attribute of attributes) {
    const unit = ['bag_width_in', 'bag_length_in'].includes(attribute.code) ? 'in'
      : familyCode === 'BOX' && ['width', 'length', 'thickness'].includes(attribute.code) ? 'mm' : null;
    if (unit && attribute.unit && attribute.unit !== unit) {
      throw new Error(`Check the saved unit for ${attribute.code}. Expected ${unit}, found ${attribute.unit}.`);
    }
  }
  return buildPackagingSku(familyCode, specs);
}

// Recompute the plan inside the apply transaction so concurrent catalog edits
// are retried against the latest dimensions. All operational links keep the same item ID.
export async function migratePackagingSkus(companyId, apply = false) {
  async function run(session = null) {
    const packing = await ItemClass.findOne({ companyId, code: 'PACKAGING' }).select('_id').session(session).lean();
    if (!packing) return [];
    const families = await ItemFamily.find({ companyId, itemClassId: packing._id,
      code: { $in: ['PLASTIC_BAG', 'WOVEN_BAG', 'BOX'] } }).select('code name').session(session).lean();
    const familyById = new Map(families.map(family => [String(family._id), family]));
    const items = await ItemMaster.find({ companyId, itemClassId: packing._id,
      familyId: { $in: families.map(family => family._id) } })
      .select('name sku familyId attributes').sort({ sku: 1 }).session(session).lean();
    const groups = new Map();
    const rows = items.map(item => {
      const family = familyById.get(String(item.familyId));
      const row = { itemId: item._id, family: family.code, sku: item.sku };
      try {
        row.targetSku = skuForSavedItem(family.code, item.attributes || []);
        const peers = groups.get(row.targetSku) || [];
        peers.push(row.sku);
        groups.set(row.targetSku, peers);
      } catch (error) {
        row.issue = error.message;
      }
      return row;
    });

    const holders = await ItemMaster.find({ companyId, sku: { $in: [...groups.keys()] } })
      .select('sku').session(session).lean();
    const ownerBySku = new Map(holders.map(item => [item.sku, String(item._id)]));
    const updates = [];
    for (const [index, row] of rows.entries()) {
      if (row.issue || row.sku === row.targetSku) continue;
      const peers = groups.get(row.targetSku);
      const owner = ownerBySku.get(row.targetSku);
      if (peers.length > 1) {
        row.issue = `The same SKU is generated for ${peers.join(', ')}.`;
      } else if (owner && owner !== String(row.itemId)) {
        row.issue = `The SKU is already assigned to item ${owner}.`;
      } else {
        const item = items[index];
        const fields = itemSearchFields(row.targetSku, item.name, familyById.get(String(item.familyId)).name, item.attributes);
        updates.push({ updateOne: { filter: { _id: item._id, companyId, sku: item.sku },
          update: { $set: { sku: row.targetSku, ...fields }, $inc: { __v: 1 } } } });
      }
    }
    if (apply && updates.length) {
      const indexes = await ItemMaster.collection.indexes();
      if (!indexes.some(index => index.unique && !index.partialFilterExpression
        && Object.keys(index.key).length === 2 && index.key.companyId === 1 && index.key.sku === 1)) {
        throw new Error('The unique company/SKU index is missing. Restore the Item Master indexes before renaming.');
      }
      const result = await ItemMaster.bulkWrite(updates, { session });
      if (result.matchedCount !== updates.length) throw new Error('An item changed during the rename. Retry the migration.');
    }
    return rows.map(row => ({ ...row, result: row.issue ? 'needs review' : row.sku === row.targetSku ? 'current' : apply ? 'renamed' : 'ready' }));
  }
  return apply ? mongoose.connection.transaction(run) : run();
}

async function main() {
  const { values } = parseArgs({ options: { company: { type: 'string' }, apply: { type: 'boolean' } } });
  if (values.company && !mongoose.isObjectIdOrHexString(values.company)) throw new Error('Invalid --company=<ObjectId>.');
  await import('dotenv/config');
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error('Set MONGO_URI to the ERP database.');
  await mongoose.connect(uri, { autoCreate: false, autoIndex: false, serverSelectionTimeoutMS: 8000 });
  try {
    const companies = await Company.find(values.company ? { _id: values.company } : {}).select('_id').limit(2).lean();
    if (companies.length !== 1) throw new Error('Specify an existing --company=<ObjectId> to select one company.');
    const companyId = companies[0]._id;
    const items = await migratePackagingSkus(companyId, values.apply);
    console.log(JSON.stringify({ database: mongoose.connection.name, companyId,
      mode: values.apply ? 'apply' : 'preview', items }, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
