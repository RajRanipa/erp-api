import { readFile } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import mongoose from 'mongoose';
import Company from '../models/Company.js';
import ItemClass from '../models/ItemClass.js';
import ItemAttributeDefinition from '../models/ItemAttributeDefinition.js';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster, { ITEM_MASTER_STATUSES } from '../models/ItemMaster.js';
import { prepareItemMasterPayload } from '../services/itemMasterService.js';
import { assertOriginalItems, readReplacementState, replaceItemMasterCatalog, verifyReplacementSource } from '../services/itemMasterReplacement.js';

const usage = 'Usage: npm run import:items -- <file.json> [--company=<id>] [--apply --confirm=<database>]';
const invalid = message => { throw new Error(message); };
const policyKeys = ['lotTracked', 'serialTracked', 'serialControlMode', 'expiryTracked'];
const capabilityKeys = ['inventory', 'purchasable', 'manufacturable', 'consumable', 'sellable'];

function inputPolicy(row, payload) {
  const uom = row.uom;
  if (!uom || !/^[a-z0-9][a-z0-9_-]*$/i.test(uom.base || '')
    || (uom.catch !== null && !/^[a-z0-9][a-z0-9_-]*$/i.test(uom.catch || ''))
    || !['NONE', 'MEASURED', 'DERIVED', 'NOMINAL'].includes(uom.mode)
    || (uom.nominalFactor !== null && (!Number.isFinite(uom.nominalFactor) || uom.nominalFactor < 0))) {
    invalid('Invalid or missing saved UOM policy.');
  }
  if (!row.tracking || policyKeys.some(key => key === 'serialControlMode'
    ? !['NONE', 'INFORMATIONAL', 'REQUIRED'].includes(row.tracking[key]) : typeof row.tracking[key] !== 'boolean')
    || !row.capabilities || capabilityKeys.some(key => typeof row.capabilities[key] !== 'boolean')) {
    invalid('Invalid or missing saved tracking/capability settings.');
  }
  if (!ITEM_MASTER_STATUSES.includes(row.status) || !Number.isFinite(row.minimumStock) || row.minimumStock < 0) {
    invalid('Invalid lifecycle status or minimum stock.');
  }
  return { ...payload, baseUom: uom.base, catchUom: uom.catch, catchMode: uom.mode,
    nominalFactor: uom.nominalFactor,
    trackingPolicy: Object.fromEntries(policyKeys.map(key => [key, row.tracking[key]])),
    capabilities: Object.fromEntries(capabilityKeys.map(key => [key, row.capabilities[key]])),
    minimumStock: row.minimumStock, status: row.status,
    statusHistory: [{ from: null, to: row.status, reason: `Catalog snapshot imported from ${row.previousSku || row.sku}` }],
  };
}

async function run() {
  const [file, ...args] = process.argv.slice(2);
  const replace = args.includes('--replace');
  const value = flag => args.find(arg => arg.startsWith(`--${flag}=`))?.slice(flag.length + 3);
  const knownArgs = replace ? /^--(?:confirm=|db=|source=|backup=|apply$|replace$)/ : /^--(?:company=|confirm=|apply$)/;
  if (!file || file.startsWith('-') || args.some(arg => !knownArgs.test(arg))) invalid(usage);
  const apply = args.includes('--apply');
  // A normal import remains local-only. Replacing a catalog requires a separate explicit connection.
  const uri = (replace ? process.env.ITEM_REPLACE_MONGO_URI : process.env.ITEM_IMPORT_MONGO_URI) || '';
  const target = uri.match(/^mongodb:\/\/127\.0\.0\.1:\d{4,5}\/(orient_(?:local|test|reset)_[a-z0-9_]+)(?:\?(?:directConnection=true|replicaSet=[a-zA-Z0-9_-]+))?$/);
  const atlas = /^mongodb\+srv:\/\/[^/]*@[a-z0-9.-]+\.mongodb\.net(?:[/?]|$)/i.test(uri);
  if (!target && !(replace && atlas)) invalid(replace
    ? 'Set ITEM_REPLACE_MONGO_URI privately to an Atlas Drivers URI or dedicated local test URI.'
    : 'Set ITEM_IMPORT_MONGO_URI to a dedicated loopback database named orient_local_*, orient_test_* or orient_reset_*.');
  const database = replace ? value('db') : target[1];
  if (replace && (!/^[a-zA-Z0-9_-]+$/.test(database || '') || ['admin', 'local', 'config'].includes(database)
    || (target && target[1] !== database) || !value('source'))) {
    invalid('For replacement, specify --db=<database> and --source=<original export JSON>.');
  }
  if (atlas && /[?&](?:tls=false|ssl=false|tlsinsecure=true|tlsallowinvalidcertificates=true|tlsallowinvalidhostnames=true)(?:&|$)/i.test(uri)) {
    invalid('Use the Atlas Drivers URI with normal TLS verification.');
  }
  const input = JSON.parse(await readFile(file, 'utf8'));
  if (input.kind === 'item-master-source-snapshot') {
    invalid('This is a saved source catalog, not a prepared import. Resolve SKU conflicts and unit changes before importing.');
  }
  if (input.schemaVersion !== 1 || !Array.isArray(input.items) || !input.items.length || input.items.length > 1000) {
    invalid('Expected a version 1 Item Master snapshot with 1–1000 rows.');
  }
  const source = replace ? JSON.parse(await readFile(value('source'), 'utf8')) : null;
  const requestedCompany = source ? verifyReplacementSource(source, input, database) : value('company');
  const confirmation = replace ? `REPLACE:${database}:${source.itemCount}` : database;
  if (apply && value('confirm') !== confirmation) invalid(`Add --confirm=${confirmation} to apply this import.`);
  const backup = replace && value('backup');
  if (replace && apply && (!backup || !isAbsolute(backup))) invalid('Supply --backup=<new absolute path> before applying a replacement.');

  await mongoose.connect(uri, { dbName: database, autoCreate: false, autoIndex: false,
    ...(target ? { directConnection: true } : {}), serverSelectionTimeoutMS: 8000 });
  if (mongoose.connection.db.databaseName !== database) invalid('Connected to an unexpected database.');
  if (requestedCompany && !mongoose.isObjectIdOrHexString(requestedCompany)) invalid('Invalid --company value.');
  const companies = await Company.find(requestedCompany ? { _id: requestedCompany } : {}).limit(2).select('_id').lean();
  if (companies.length !== 1) invalid('Target company was not found or is ambiguous. Use --company=<id>.');
  const companyId = companies[0]._id;
  const families = await ItemFamily.find({ companyId, status: 'active', code: { $in: input.items.map(row => row.family) } })
    .populate({ path: 'itemClassId', match: { companyId, status: 'active' } })
    .populate({ path: 'attributeRules.attributeId', match: { companyId, status: 'active' } }).lean();
  const familyByCode = new Map(families.map(family => [family.code, family]));
  const existing = replace ? [] : await ItemMaster.find({ companyId }).limit(input.items.length + 1)
    .select('_id sku familyId attributeFingerprint').lean();
  const existingBySku = new Map(existing.map(item => [item.sku, item]));

  const skuAliases = new Map();
  const staged = new Map();
  for (const row of input.items) {
    if (!row || typeof row.sku !== 'string' || !/^[A-Z0-9][A-Z0-9_-]{0,99}$/.test(row.sku)) invalid('Invalid SKU in an import row.');
    if (staged.has(row.sku)) invalid(`The file assigns SKU ${row.sku} more than once.`);
    const family = familyByCode.get(row.family);
    if (!family?.itemClassId || family.itemClassId.code !== row.category) invalid(`${row.sku}: target family ${row.family} or class ${row.category} is missing.`);
    const identity = { _id: existingBySku.get(row.sku)?._id || new mongoose.Types.ObjectId(), family };
    staged.set(row.sku, identity);
    for (const alias of new Set([row.sku, row.previousSku].filter(Boolean))) {
      if (skuAliases.has(alias)) invalid(`Ambiguous SKU reference ${alias}.`);
      skuAliases.set(alias, identity);
    }
  }

  const warnings = [];
  const identities = new Set();
  const docs = [];
  for (const row of input.items) {
    try {
      const { _id, family } = staged.get(row.sku);
      if (!row.attributes || typeof row.attributes !== 'object' || Array.isArray(row.attributes)) invalid('Attributes must be keyed by specification code.');
      const definitions = new Map(family.attributeRules.map(rule => [rule.attributeId?.code, rule.attributeId]));
      const attributes = Object.fromEntries(Object.entries(row.attributes).map(([code, value]) => {
        const definition = definitions.get(code);
        if (!definition) invalid(`Target family does not define ${code}.`);
        if (definition.dataType !== 'reference' || value === null) return [code, value];
        const linked = skuAliases.get(value?.sku);
        if (!linked || (definition.referenceFamilyCode && linked.family.code !== definition.referenceFamilyCode)) {
          invalid(`Reference ${code} must point to an Item SKU in this file and the correct family.`);
        }
        return [code, linked._id];
      }));
      const payload = prepareItemMasterPayload(companyId, null, family, { ...row, attributes }, { preserveLegacySku: true });
      const key = `${family._id}:${payload.attributeFingerprint}`;
      if (identities.has(key)) invalid('This specification identity is already present in the file.');
      identities.add(key);
      if (row.uom?.base !== family.uomPolicy.baseUom) {
        warnings.push(`${row.sku}: kept saved base UOM ${row.uom?.base}, not the ${family.uomPolicy.baseUom} family default.`);
      }
      const document = new ItemMaster({ _id, ...inputPolicy(row, payload) });
      await document.validate();
      docs.push(document.toObject());
    } catch (error) {
      invalid(`${row.sku}: ${error.message}`);
    }
  }
  const alreadyImported = existing.length === docs.length && docs.every(doc => {
    const old = existingBySku.get(doc.sku);
    return old && String(old.familyId) === String(doc.familyId) && old.attributeFingerprint === doc.attributeFingerprint;
  });
  if (replace) {
    const db = mongoose.connection.db;
    const state = await readReplacementState(db, companyId, source.itemCount);
    assertOriginalItems(source, state);
    if (apply) {
      const hello = await db.admin().command({ hello: 1 });
      if (!(hello.setName && hello.isWritablePrimary) && hello.msg !== 'isdbgrid') {
        invalid('The target does not support this transactional replacement. No items were deleted.');
      }
      await replaceItemMasterCatalog({ db, client: mongoose.connection.getClient(), companyId, source, state, docs, backup });
    }
    console.log(JSON.stringify({ database, companyId, mode: apply ? 'replacement applied' : 'replacement preview',
      oldItems: state.rows.length, newItems: docs.length, changedSkus: input.items.filter(row => row.previousSku !== row.sku).length,
      ...(apply ? { backup } : { confirmation }), warnings }, null, 2));
    return;
  }
  if (existing.length && !alreadyImported) invalid('Target Item Master is not empty. This importer never replaces or updates existing items.');
  if (apply && !alreadyImported) {
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    if (!hello.setName || !hello.isWritablePrimary) invalid('Apply requires a local replica set primary.');
    await ItemMaster.createIndexes();
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        if (await ItemMaster.exists({ companyId }).session(session)) invalid('Target changed after validation; no items were created.');
        await ItemMaster.insertMany(docs, { session, ordered: true });
      });
    } finally {
      await session.endSession();
    }
  }
  console.log(JSON.stringify({ database, file: basename(file), mode: apply ? 'apply' : 'preview',
    created: apply && !alreadyImported ? docs.length : 0,
    alreadyPresent: alreadyImported ? docs.length : 0, items: docs.map(doc => ({ sku: doc.sku, status: doc.status })), warnings }, null, 2));
}

try {
  await run();
} catch (error) {
  const isMongoFailure = typeof error.code === 'number' || /^Mongo/.test(error.name || '');
  console.error(isMongoFailure
    ? `Database operation failed (${error.codeName || error.code || error.name}). Verify the live catalog before retrying.`
    : error.message);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
