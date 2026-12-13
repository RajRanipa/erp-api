import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import mongoose from 'mongoose';
import { buildFinishedGoodsSku, usesFinishedGoodsSku } from '../services/finishedGoodsSku.js';

const { MongoClient, ObjectId } = mongoose.mongo;
class ExportError extends Error {}
const fail = message => { throw new ExportError(message); };
const valueOf = (attribute, allById) => attribute.valueNumber ?? attribute.valueBoolean
  ?? attribute.valueDate ?? (attribute.valueRef ? {
    sku: allById.get(String(attribute.valueRef))?.sku ?? null,
    sourceItemId: String(attribute.valueRef),
  } : attribute.valueString ?? null);

async function run(client) {
  const [file, ...args] = process.argv.slice(2);
  const database = args.find(arg => arg.startsWith('--db='))?.slice(5);
  const requestedCompany = args.find(arg => arg.startsWith('--company='))?.slice(10);
  if (!file || !/\.json$/i.test(file) || !/^[a-zA-Z0-9_-]+$/.test(database || '')
      || args.some(arg => !/^--(?:db|company)=/.test(arg))) {
    fail('Usage: npm run export:items -- <new-file.json> --db=<database name> [--company=<ObjectId>]');
  }
  if (['admin', 'local', 'config'].includes(database)) fail('Select the ERP database, not a MongoDB system database.');
  if (requestedCompany && !/^[a-f0-9]{24}$/i.test(requestedCompany)) fail('Invalid company ObjectId.');
  await client.connect();
  const db = client.db(database, { readPreference: 'primary', readConcern: { level: 'majority' } });
  const items = db.collection('itemmasters');
  const companies = requestedCompany ? [new ObjectId(requestedCompany)] : await items.distinct('companyId');
  if (companies.length !== 1 || !companies[0]) {
    fail(companies.length > 1 ? 'More than one company has items. Specify --company=<ObjectId>.'
      : 'No Item Master records found. Confirm the database name in Atlas; no file was written.');
  }
  const companyId = companies[0];
  const filter = { companyId };
  const before = await items.countDocuments(filter);
  if (!before) fail('No Item Master records found for that company; no file was written.');
  const [rows, families, classes] = await Promise.all([
    items.find(filter, { projection: { searchText: 0, searchTokens: 0, statusHistory: 0,
      createdBy: 0, updatedBy: 0, __v: 0 } }).sort({ sku: 1, _id: 1 }).toArray(),
    db.collection('itemfamilies').find(filter, { projection: { code: 1, name: 1 } }).toArray(),
    db.collection('itemclasses').find(filter, { projection: { code: 1, name: 1 } }).toArray(),
  ]);
  const after = await items.countDocuments(filter);
  if (before !== rows.length || after !== rows.length) fail('The catalog changed during export. Pause edits/deletions and retry.');
  const allById = new Map(rows.map(row => [String(row._id), row]));
  const familyById = new Map(families.map(row => [String(row._id), row]));
  const classById = new Map(classes.map(row => [String(row._id), row]));
  const warnings = [];
  const proposedBySku = new Map();
  const snapshotItems = rows.map(row => {
    const family = familyById.get(String(row.familyId));
    const itemClass = classById.get(String(row.itemClassId));
    const attributes = Object.fromEntries((row.attributes ?? []).map(spec => [spec.code, valueOf(spec, allById)]));
    if (!family || !itemClass) warnings.push(`${row.sku}: family or category record could not be resolved; saved original IDs.`);
    for (const [code, value] of Object.entries(attributes)) {
      if (value && typeof value === 'object' && 'sourceItemId' in value && !value.sku) {
        warnings.push(`${row.sku}: ${code} references an item not present in this export.`);
      }
    }
    let proposedSku = row.sku;
    if (usesFinishedGoodsSku({ code: family?.code, itemClassId: itemClass })) {
      try {
        proposedSku = buildFinishedGoodsSku(family.code, attributes);
      } catch (error) {
        proposedSku = null;
        warnings.push(`${row.sku}: ${error.message}`);
      }
    } else if (itemClass?.code === 'FINISHED_GOOD') {
      warnings.push(`${row.sku}: this finished-good family has no new SKU rule; retained current code in the snapshot.`);
    }
    if (proposedSku) proposedBySku.set(proposedSku, [...(proposedBySku.get(proposedSku) || []), row.sku]);
    if (family?.code === 'PLASTIC_BAG' && row.baseUom !== 'nos') {
      warnings.push(`${row.sku}: plastic bag is currently saved in ${row.baseUom}. Review for a new nos/piece item; no units were converted.`);
    }
    return {
      sku: row.sku, proposedSku, name: row.name, description: row.description ?? '',
      category: itemClass?.code ?? null, family: family?.code ?? null,
      status: row.status, minimumStock: row.minimumStock ?? 0,
      uom: { base: row.baseUom, catch: row.catchUom ?? null, mode: row.catchMode, nominalFactor: row.nominalFactor ?? null },
      tracking: row.trackingPolicy, capabilities: row.capabilities,
      attributes,
      attributeMetadata: (row.attributes ?? []).map(spec => ({ code: spec.code, dataType: spec.dataType,
        unit: spec.unit, displayValue: spec.displayValue, normalizedValue: spec.normalizedValue })),
      sourceIds: { item: String(row._id), family: String(row.familyId), category: String(row.itemClassId) },
    };
  });
  const skuConflicts = [...proposedBySku].filter(([, current]) => current.length > 1)
    .map(([proposedSku, currentSkus]) => ({ proposedSku, currentSkus }));
  const path = resolve(file);
  await writeFile(path, `${JSON.stringify({
    schemaVersion: 1, kind: 'item-master-source-snapshot', exportedAt: new Date().toISOString(),
    source: { database, companyId: String(companyId) }, itemCount: snapshotItems.length,
    skuConflicts, warnings, items: snapshotItems,
  }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ database, exportedItems: snapshotItems.length, proposedSkuConflicts: skuConflicts.length,
    warnings: warnings.length, file: path }, null, 2));
}

let client;
try {
  const uri = process.env.ITEM_EXPORT_MONGO_URI;
  if (!uri) fail('Set ITEM_EXPORT_MONGO_URI privately to a read-only connection string. No .env settings are used.');
  try {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
  } catch {
    fail('Invalid MongoDB connection string. Check the Atlas Drivers URI and password encoding.');
  }
  await run(client);
} catch (error) {
  if (error instanceof ExportError) console.error(error.message);
  else if (error.code === 'EEXIST') console.error('The JSON file already exists. Choose a new filename; the existing file was not overwritten.');
  else if (error instanceof SyntaxError) console.error('The input could not be parsed. Check the database name and connection configuration.');
  else console.error(`Export failed (${error.codeName || error.code || error.name}). Check access, credentials, and the output folder.`);
  process.exitCode = 1;
} finally {
  await client?.close();
}
