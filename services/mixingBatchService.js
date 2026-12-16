import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import Campaign from '../models/Campaign.js';
import CampaignOperationEntry from '../models/CampaignOperationEntry.js';
import FurnaceFeed from '../models/FurnaceFeed.js';
import { formatShotName } from '../utils/displayName.js';
import { AppError } from '../utils/errorHandler.js';
import { factoryDay, factoryOccurrence, factoryOccurrenceFromDate } from '../utils/factoryDate.js';
import { recordCampaignOperation } from './campaignOperationsService.js';

const CAMPAIGN_FIELDS = 'name status startDate endDate';
const BATCH_FIELDS = 'campaignId at date time feed batchNo grade materials approvedShortsKg note active voidedAt voidReason '
  + 'warehouseId warehouse inventoryTransactionId inventoryTransactionNo inventoryReversalTransactionId inventoryReversalTransactionNo';
const MAX_FEED_BATCHES = 100;
const validGrades = new Set(['1260', '1425']);

const invalid = message => new AppError(message, { statusCode: 400, code: 'INVALID_MIXING_BATCH_QUERY' });
const feedError = (message, code, statusCode = 409) => new AppError(message, { statusCode, code });
const label = value => typeof value === 'string' ? value.trim() : '';
const objectId = (value, field) => {
  if (!mongoose.isObjectIdOrHexString(value)) throw invalid(`Invalid ${field}`);
  return new mongoose.Types.ObjectId(value);
};
const roundKg = value => Number(value.toFixed(6));
const allMixes = companyId => ({ companyId, type: 'MIX' });
const mixedWhen = row => row.date ? { date: row.date, time: row.time ?? null } : factoryOccurrenceFromDate(row.at);
const totalWeight = materials => (materials ?? []).reduce((sum, row) => sum + row.weightKg, 0);
const presentedMaterials = (materials = []) => materials.map(row => ({
  ...row, name: formatShotName(row.name, row.family),
}));

function pageNumber(value, name, fallback) {
  if (value === undefined) return fallback;
  if (Array.isArray(value) || !/^\d+$/.test(String(value))) throw invalid(`Enter a valid ${name}`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw invalid(`Enter a valid ${name}`);
  return number;
}

function presentBatch(row, campaign) {
  const materials = presentedMaterials(row.materials);
  const actualShortsKg = materials.reduce(
    (sum, material) => sum + (material.family === 'SHORTS' ? material.weightKg : 0), 0,
  );
  return {
    ...row,
    ...mixedWhen(row),
    materials,
    feed: row.feed ?? null,
    campaign: campaign || null,
    totalKg: roundKg(totalWeight(materials)),
    actualShortsKg: roundKg(actualShortsKg),
  };
}

export async function listMixingBatches(company, query = {}) {
  const companyId = objectId(company, 'company identifier');
  const requestedPage = pageNumber(query.page, 'page', 1);
  const limit = Math.min(pageNumber(query.limit, 'page size', 25), 100);
  const filter = allMixes(companyId);
  if (query.campaignId !== undefined) filter.campaignId = objectId(query.campaignId, 'Campaign identifier');
  if (query.grade !== undefined) {
    if (!validGrades.has(query.grade)) throw invalid('Choose 1260 °C or 1425 °C');
    filter.grade = query.grade;
  }
  if (query.search !== undefined && typeof query.search !== 'string') throw invalid('Enter a single search value');
  const search = label(query.search);
  if (search.length > 100) throw invalid('Search must be at most 100 characters');
  if (search) {
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(escaped.replace(/\b(shorts?|shots?)\b/gi, '(?:shorts?|shots?)'), 'i');
    filter.$or = [{ batchNo: match }, { 'materials.sku': match }, { 'materials.name': match }];
  }

  const [total, campaigns] = await Promise.all([
    CampaignOperationEntry.countDocuments(filter),
    Campaign.find({ companyId }).select(CAMPAIGN_FIELDS).sort({ startDate: -1, _id: -1 }).lean(),
  ]);
  const pages = Math.ceil(total / limit);
  const page = Math.min(requestedPage, Math.max(pages, 1));
  const running = campaigns.find(campaign => campaign.status === 'RUNNING');
  const [entries, closing] = await Promise.all([
    CampaignOperationEntry.find(filter).select(BATCH_FIELDS)
      .sort({ at: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    running ? CampaignOperationEntry.findOne({
      companyId, campaignId: running._id, type: 'METER', meterRole: 'END', active: true,
    }).select('at').sort({ at: -1 }).lean() : null,
  ]);
  const byCampaign = new Map(campaigns.map(campaign => [String(campaign._id), campaign]));
  return {
    batches: entries.map(row => presentBatch(row, byCampaign.get(String(row.campaignId)))),
    pagination: { page, limit, total, pages },
    campaigns,
    activeCampaign: running ? { ...running, shutdownAt: closing?.at ?? null } : null,
  };
}

export async function createMixingBatch(company, actor, key, input = {}) {
  const { campaignId: requestedCampaign, batchNo, grade, materials, approvedShortsKg, at, date, time, note, warehouseId } = input;
  const { companyId, campaignId, entryId } = await recordCampaignOperation(
    company, requestedCampaign, actor, key,
    { type: 'MIX', batchNo, grade, materials, approvedShortsKg, at, date, time, note, warehouseId },
  );
  const [row, campaign] = await Promise.all([
    CampaignOperationEntry.findOne({ _id: entryId, companyId, campaignId, type: 'MIX' })
      .select(BATCH_FIELDS).lean(),
    Campaign.findOne({ _id: campaignId, companyId }).select(CAMPAIGN_FIELDS).lean(),
  ]);
  if (!row) {
    throw new AppError('Mixing batch not found', { statusCode: 404, code: 'MIXING_BATCH_NOT_FOUND' });
  }
  return presentBatch(row, campaign);
}

export async function listPendingMixingBatches(company, query = {}) {
  const companyId = objectId(company, 'company identifier');
  const requestedPage = pageNumber(query.page, 'page', 1);
  const limit = Math.min(pageNumber(query.limit, 'page size', 25), MAX_FEED_BATCHES);
  const filter = { ...allMixes(companyId), active: true, feed: null };
  if (query.campaignId !== undefined) filter.campaignId = objectId(query.campaignId, 'Campaign identifier');
  if (query.date !== undefined) {
    filter.at = { $lt: factoryDay(query.date, 'Feed date').plus({ days: 1 }).toJSDate() };
  }
  const total = await CampaignOperationEntry.countDocuments(filter);
  const pages = Math.ceil(total / limit);
  const page = Math.min(requestedPage, Math.max(pages, 1));
  const rows = await CampaignOperationEntry.find(filter).select(BATCH_FIELDS)
    .sort({ at: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean();
  const campaignIds = [...new Set(rows.map(row => String(row.campaignId)))];
  const campaigns = await Campaign.find({ companyId, _id: { $in: campaignIds } }).select(CAMPAIGN_FIELDS).lean();
  const byCampaign = new Map(campaigns.map(campaign => [String(campaign._id), campaign]));
  return {
    batches: rows.map(row => presentBatch(row, byCampaign.get(String(row.campaignId)))),
    pagination: { page, limit, total, pages },
  };
}

const emptyTotals = () => ({ mixedCount: 0, fedCount: 0, mixedKg: 0, fedKg: 0, pendingCount: 0 });

function tally(totals, weight, mixed, fed, pending) {
  if (mixed) {
    totals.mixedCount++;
    totals.mixedKg += weight;
  }
  if (fed) {
    totals.fedCount++;
    totals.fedKg += weight;
  }
  if (pending) totals.pendingCount++;
}

const roundedTotals = totals => ({ ...totals, mixedKg: roundKg(totals.mixedKg), fedKg: roundKg(totals.fedKg) });

export async function getMixingBatchReport(company, query = {}) {
  const companyId = objectId(company, 'company identifier');
  const day = factoryDay(query.date, 'Report date');
  const date = day.toISODate();
  const dayEnd = day.plus({ days: 1 }).toJSDate();
  const filter = {
    ...allMixes(companyId), active: true,
    $or: [
      { at: { $gte: day.toJSDate(), $lt: dayEnd } },
      { 'feed.date': date },
      { at: { $lt: dayEnd }, $or: [{ feed: null }, { 'feed.date': { $gt: date } }] },
    ],
  };
  if (query.campaignId !== undefined) filter.campaignId = objectId(query.campaignId, 'Campaign identifier');

  const totals = emptyTotals();
  const groups = new Map();
  const rows = CampaignOperationEntry.find(filter).select('at date feed.date grade materials')
    .sort({ at: -1, _id: -1 }).lean().cursor();
  for await (const row of rows) {
    const { date: mixDate } = mixedWhen(row);
    const mixed = mixDate === date;
    const fed = row.feed?.date === date;
    const pending = mixDate <= date && (!row.feed || row.feed.date > date);
    const materials = presentedMaterials(row.materials)
      .sort((left, right) => String(left.itemId).localeCompare(String(right.itemId)));
    // IDs preserve distinct Alumina grades and an ordered key groups the same mix
    // regardless of which material operators enter first.
    const composition = JSON.stringify([row.grade, materials.map(material => [String(material.itemId), material.weightKg])]);
    if (!groups.has(composition)) groups.set(composition, { grade: row.grade, materials, ...emptyTotals() });
    const weight = totalWeight(materials);
    tally(groups.get(composition), weight, mixed, fed, pending);
    tally(totals, weight, mixed, fed, pending);
  }
  return {
    date,
    groups: [...groups.values()]
      .sort((left, right) => String(left.grade ?? '').localeCompare(String(right.grade ?? '')) || right.mixedCount - left.mixedCount)
      .map(roundedTotals),
    totals: roundedTotals(totals),
  };
}

function presentFeed(feed, batchIds, occurrence) {
  if (feed.date !== occurrence.date || (feed.time ?? null) !== occurrence.time
    || feed.batchIds.length !== batchIds.length
    || feed.batchIds.some((id, index) => String(id) !== batchIds[index])) {
    throw feedError('This request was already used for a different furnace feed', 'FURNACE_FEED_REQUEST_REUSED');
  }
  return { batchIds: feed.batchIds, date: feed.date, time: feed.time ?? null, fedCount: feed.batchIds.length };
}

export async function recordFurnaceFeed(company, actor, key, input = {}) {
  const companyId = objectId(company, 'company identifier');
  const by = objectId(actor, 'operator identifier');
  const requestKey = label(key);
  if (!requestKey || requestKey.length > 120) {
    throw feedError('Enter a valid furnace feed request key', 'FURNACE_FEED_REQUEST_KEY_REQUIRED', 400);
  }
  if (!Array.isArray(input.batchIds) || !input.batchIds.length || input.batchIds.length > MAX_FEED_BATCHES) {
    throw feedError(`Select one to ${MAX_FEED_BATCHES} batches`, 'INVALID_FURNACE_FEED_BATCHES', 400);
  }
  const batchIds = input.batchIds.map(value => String(objectId(value, 'batch identifier'))).sort();
  if (new Set(batchIds).size !== batchIds.length) {
    throw feedError('Select each batch once', 'DUPLICATE_FURNACE_FEED_BATCH', 400);
  }
  const occurrence = factoryOccurrence(input, 'Furnace feed');
  const feedId = createHash('sha256').update(JSON.stringify([String(companyId), requestKey])).digest('hex');
  const identity = { _id: feedId, companyId };

  try {
    return await FurnaceFeed.db.transaction(async session => {
      const previous = await FurnaceFeed.findOne(identity).session(session).lean();
      if (previous) return presentFeed(previous, batchIds, occurrence);

      const filter = { ...allMixes(companyId), _id: { $in: batchIds }, active: true, feed: null };
      const rows = await CampaignOperationEntry.find(filter).select('at date time').session(session).lean();
      if (rows.length !== batchIds.length) {
        throw feedError('Some batches are no longer waiting to be fed. Reload and select the remaining batches.', 'FURNACE_FEED_BATCH_UNAVAILABLE');
      }
      if (rows.some(row => {
        const when = mixedWhen(row);
        return when.date > occurrence.date
          || (when.date === occurrence.date && when.time && occurrence.time && when.time > occurrence.time);
      })) {
        throw feedError('Furnace feed cannot occur before the selected batch was mixed', 'FURNACE_FEED_BEFORE_MIX', 400);
      }

      const { date, time } = occurrence;
      const [feed] = await FurnaceFeed.create([{ ...identity, by, batchIds, date, time }], { session });
      const updated = await CampaignOperationEntry.updateMany(filter, { $set: { feed: { feedId, date, time } } }, { session });
      if (updated.modifiedCount !== batchIds.length) {
        throw feedError('Some batches are no longer waiting to be fed. Reload and select the remaining batches.', 'FURNACE_FEED_BATCH_UNAVAILABLE');
      }
      return presentFeed(feed, batchIds, occurrence);
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const previous = await FurnaceFeed.findOne(identity).lean();
    if (!previous) throw error;
    return presentFeed(previous, batchIds, occurrence);
  }
}
