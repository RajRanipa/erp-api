import { isDeepStrictEqual } from 'node:util';
import { writeFile } from 'node:fs/promises';
import mongoose from 'mongoose';

const { EJSON } = mongoose.mongo.BSON;

// These records either refer to item IDs or carry copies of old SKU/stock data.
// For a fresh start, stop rather than deleting these collections or dangling references.
const operationalCollections = Object.freeze([
  'inventorybalances', 'inventorycostbalances', 'inventorylots', 'inventoryserials', 'inventorytransactions',
  'blanketqualityholds', 'blanketstockactions', 'approvedpackingbatches',
  'manufacturingrecipes', 'itempackingoptions', 'productionorders', 'productionblanketrolls', 'gatewayingestbatches',
  'campaignoperationentries', 'furnacefeeds',
  'purchaseorders', 'purchaseinvoices', 'purchasereturns', 'goodsreceipts',
  'salesorders', 'dispatchorders', 'dispatchserialclaims',
  'inventorybalancev2', 'inventorylotv2', 'inventoryserialv2', 'inventorytransactionv2',
  'manufacturingrecipev2', 'productionorderv2', 'batches',
]);

const fail = message => { throw new Error(message); };
const rowId = value => String(value?._id ?? value ?? '');
const plain = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const same = (left, right) => isDeepStrictEqual(plain(left), plain(right));
const valueOf = attribute => attribute.valueNumber ?? attribute.valueBoolean ?? attribute.valueDate
  ?? (attribute.valueRef ? { sourceItemId: rowId(attribute.valueRef) } : attribute.valueString ?? null);

export function verifyReplacementSource(source, input, database) {
  if (source?.kind !== 'item-master-source-snapshot' || source.schemaVersion !== 1 || source.source?.database !== database
    || !mongoose.isObjectIdOrHexString(source.source?.companyId)
    || !Array.isArray(source.items) || source.items.length === 0 || source.itemCount !== source.items.length) {
    fail('Use the original Item Master export for this exact database as --source.');
  }
  if (input.items.length !== source.items.length) fail('The original export and replacement JSON do not contain the same number of items.');
  const ids = new Set();
  const codes = new Set();
  for (const row of source.items) {
    if (!mongoose.isObjectIdOrHexString(row?.sourceIds?.item) || !row.sku
      || ids.has(row.sourceIds.item) || codes.has(row.sku)) fail('Duplicate or missing item ID/SKU in the original export.');
    ids.add(row.sourceIds.item);
    codes.add(row.sku);
  }
  const sources = new Map(source.items.map(row => [row.sku, row]));
  for (const row of input.items) {
    const saved = sources.get(row?.previousSku);
    if (!saved || saved.family !== row.family || saved.category !== row.category) {
      fail('Each replacement item must match exactly one previous SKU and family in the original export.');
    }
    sources.delete(row.previousSku);
  }
  return source.source.companyId;
}

export async function readReplacementState(db, companyId, expectedCount, session) {
  const rows = await db.collection('itemmasters').find({ companyId }, { session })
    .sort({ _id: 1 }).limit(expectedCount + 1).toArray();
  const blockers = [];
  for (const name of operationalCollections) {
    const found = await db.collection(name).findOne({
      // Legacy rows without a tenant cannot be safely attributed; fail closed.
      companyId: { $in: [companyId, rowId(companyId), null] },
    }, { session, projection: { _id: 1 } });
    if (found) blockers.push(name);
  }
  return { rows, blockers };
}

export function assertOriginalItems(source, state) {
  if (state.blockers.length) {
    fail(`Replacement blocked: these operational collections still contain records for this company or without a company: ${state.blockers.join(', ')}. No items were deleted.`);
  }
  if (source.itemCount !== state.rows.length) fail(`Live item count (${state.rows.length}) does not match the saved export (${source.itemCount}); export again before replacing.`);
  const originals = new Map(source.items.map(row => [row.sourceIds.item, row]));
  for (const item of state.rows) {
    const saved = originals.get(rowId(item));
    const currentSpecs = [...(item.attributes || [])].map(attribute => [attribute.code, valueOf(attribute)])
      .sort(([a], [b]) => a.localeCompare(b));
    const sourceSpecs = Object.entries(saved?.attributes || {}).map(([code, value]) => [code,
      value && typeof value === 'object' && value.sourceItemId ? { sourceItemId: value.sourceItemId } : value,
    ]).sort(([a], [b]) => a.localeCompare(b));
    const matches = saved && saved.sku === item.sku && saved.name === item.name
      && saved.status === item.status && (saved.description ?? '') === (item.description ?? '')
      && (saved.minimumStock ?? 0) === (item.minimumStock ?? 0)
      && saved.sourceIds.family === rowId(item.familyId) && saved.sourceIds.category === rowId(item.itemClassId)
      && same(saved.uom, { base: item.baseUom, catch: item.catchUom ?? null, mode: item.catchMode, nominalFactor: item.nominalFactor ?? null })
      && same(saved.tracking, item.trackingPolicy) && same(saved.capabilities, item.capabilities)
      && same(sourceSpecs, currentSpecs);
    if (!matches) fail(`An Item changed after export (${item.sku}). Take a new read-only snapshot and prepare its replacement before deleting anything.`);
  }
}

export async function replaceItemMasterCatalog({ db, client, companyId, source, state, docs, backup }) {
  const collection = db.collection('itemmasters');
  const indexes = await collection.indexes();
  for (const keys of [{ companyId: 1, sku: 1 }, { companyId: 1, familyId: 1, attributeFingerprint: 1 }]) {
    if (!indexes.some(index => index.unique === true && same(index.key, keys))) fail('The required Item Master unique indexes are missing. No items were deleted.');
  }
  const original = EJSON.stringify(state.rows, { relaxed: false });
  await writeFile(backup, `${EJSON.stringify({
    schemaVersion: 1, kind: 'item-master-replacement-backup', createdAt: new Date(),
    database: db.databaseName, companyId, itemCount: state.rows.length, items: state.rows,
  }, null, 2, { relaxed: false })}\n`, { flag: 'wx', mode: 0o600, flush: true });
  const session = client.startSession();
  try {
    await session.withTransaction(async () => {
      const current = await readReplacementState(db, companyId, source.itemCount, session);
      assertOriginalItems(source, current);
      if (EJSON.stringify(current.rows, { relaxed: false }) !== original) fail('The catalog changed after backup. No items were deleted.');
      const deleted = await collection.deleteMany({ companyId, _id: { $in: current.rows.map(row => row._id) } }, { session });
      if (deleted.deletedCount !== source.itemCount) fail('Delete count changed; replacement rolled back.');
      const now = new Date();
      const inserted = await collection.insertMany(docs.map(doc => ({ ...doc, createdAt: now, updatedAt: now, __v: 0 })), { session, ordered: true });
      if (inserted.insertedCount !== docs.length) fail('Insert count changed; replacement rolled back.');
    }, { readPreference: 'primary', readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
  } finally {
    await session.endSession();
  }
}
