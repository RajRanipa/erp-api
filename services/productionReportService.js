import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { DateTime } from 'luxon';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import ProductionOrder from '../models/ProductionOrder.js';
import ItemMaster from '../models/ItemMaster.js';
import ItemFamily from '../models/ItemFamily.js';
import { resolveGatewayDimensions } from '../utils/gatewayDimensions.js';
import { queueOperationsAlert } from './operationsAlertService.js';
import { activeProductionReportRecipientIds } from './productionReportRecipients.js';

const REPORT_TIMEZONE = 'Asia/Kolkata';
const PRODUCT_NAMES = Object.freeze({
  1: 'Blanket',
  2: 'Bulk',
  3: 'Board',
  4: 'Module',
  5: 'ET',
});
const MODULE_STRIP_FALLBACK_FAMILY_ID = 'MODULE_STRIP';
const PRODUCTION_ROW_FIELDS = (
  'companyId campaign gatewayId recordId ingestBatchId at weightKg statusOk '
  + 'productCode moduleStripCount temperatureValue densityValue sizeCode dimensions batchNo scaleNo '
  + 'itemId inventoryStatus inventoryLastError inventorySerialNo createdAt updatedAt'
);
const PRODUCTION_RECORD_FIELDS = PRODUCTION_ROW_FIELDS
  + ' basePackingNeedsReview packingTypeCode packingChoiceCode unitsPerPack packingSelection.status packingGroupId packingMemberNo packingGroupStatus packingGroupError';
const PRODUCTION_ITEM_FIELDS = 'sku name familyId attributes baseUom catchUom';
const PRODUCTION_FAMILY_FIELDS = 'code name';
const PRODUCTION_SORT = { at: 1, _id: 1 };
const REPORT_CURSOR_BATCH_SIZE = 256;
const MAX_DIRECT_FAMILY_ITEM_IDS = 2000;

function productionItemPopulation() {
  return {
    path: 'itemId',
    select: PRODUCTION_ITEM_FIELDS,
    populate: { path: 'familyId', select: PRODUCTION_FAMILY_FIELDS },
  };
}

function reportCompanyId(companyId) {
  const value = companyId
    || process.env.PRODUCTION_REPORT_COMPANY_ID
    || process.env.GATEWAY_COMPANY_ID;
  if (!mongoose.isValidObjectId(value)) {
    throw new Error('A valid production report company is required');
  }
  return value;
}

function reportDay(date = null) {
  const value = date
    ? DateTime.fromISO(date, { zone: REPORT_TIMEZONE })
    : DateTime.now().setZone(REPORT_TIMEZONE);
  if (!value.isValid) throw new Error(`Invalid report date: ${date}`);
  return value.startOf('day');
}

export function getTodayDayShiftRange(date = null) {
  const day = reportDay(date);
  const start = day.set({ hour: 7, minute: 30 });
  const end = day.set({ hour: 19, minute: 30 });
  return {
    start: start.toUTC().toJSDate(),
    end: end.toUTC().toJSDate(),
    startIST: start.toISO(),
    endIST: end.toISO(),
  };
}

function getTodayNightShiftRange(date = null) {
  const day = reportDay(date);
  const start = day.minus({ days: 1 }).set({ hour: 19, minute: 30 });
  const end = day.set({ hour: 7, minute: 30 });
  return {
    start: start.toUTC().toJSDate(),
    end: end.toUTC().toJSDate(),
    startIST: start.toISO(),
    endIST: end.toISO(),
  };
}

export function getSelectedShiftRange(date, shift) {
  const selectedDay = reportDay(date);
  const normalizedShift = String(shift || '').trim().toUpperCase();
  if (!['DAY', 'NIGHT'].includes(normalizedShift)) {
    throw new Error('shift must be DAY or NIGHT');
  }

  const start = normalizedShift === 'DAY'
    ? selectedDay.set({ hour: 7, minute: 30 })
    : selectedDay.set({ hour: 19, minute: 30 });
  const end = normalizedShift === 'DAY'
    ? selectedDay.set({ hour: 19, minute: 30 })
    : selectedDay.plus({ days: 1 }).set({ hour: 7, minute: 30 });

  return {
    shift: normalizedShift,
    date: selectedDay.toISODate(),
    timezone: REPORT_TIMEZONE,
    start: start.toUTC().toJSDate(),
    end: end.toUTC().toJSDate(),
    startIST: start.toISO(),
    endIST: end.toISO(),
  };
}

function validateRange(start, end) {
  if (!(start instanceof Date) || Number.isNaN(start.getTime())) {
    throw new Error('Valid start date is required');
  }
  if (!(end instanceof Date) || Number.isNaN(end.getTime())) {
    throw new Error('Valid end date is required');
  }
}

function productionFilter(start, end, companyId, { campaignId } = {}) {
  validateRange(start, end);
  const query = {
    companyId: reportCompanyId(companyId),
    at: { $gte: start, $lt: end },
  };
  if (campaignId) query.campaign = campaignId;
  return query;
}

function productionRowsQuery(query, fields = PRODUCTION_ROW_FIELDS) {
  return ProductionBlanketRoll.find(query)
    .select(fields)
    .populate(productionItemPopulation())
    .sort(PRODUCTION_SORT)
    .lean();
}

async function* productionReportCursor(query) {
  const cursor = ProductionBlanketRoll.find(query)
    .select(PRODUCTION_ROW_FIELDS).sort(PRODUCTION_SORT).lean()
    .cursor({ batchSize: REPORT_CURSOR_BATCH_SIZE });
  // Hydrate each referenced item/family once per report and avoid retaining all
  // rolls just to group them. Keep the original roll order for exact arithmetic.
  const itemsById = new Map();
  const pending = [];
  async function hydrate() {
    const newIds = [...new Set(pending.flatMap(row => (
      row.itemId && !itemsById.has(String(row.itemId)) ? [String(row.itemId)] : []
    )))];
    if (newIds.length) {
      const items = await ItemMaster.find({ _id: { $in: newIds } })
        .select(PRODUCTION_ITEM_FIELDS).populate('familyId', PRODUCTION_FAMILY_FIELDS).lean();
      for (const id of newIds) itemsById.set(id, null);
      for (const item of items) itemsById.set(String(item._id), item);
    }
    for (const row of pending) {
      if (row.itemId) row.itemId = itemsById.get(String(row.itemId)) ?? null;
    }
    return pending.splice(0);
  }
  try {
    for await (const row of cursor) {
      pending.push(row);
      if (pending.length === REPORT_CURSOR_BATCH_SIZE) yield* await hydrate();
    }
    if (pending.length) yield* await hydrate();
  } finally {
    await cursor.close();
  }
}

function productionFamily(row) {
  if (row.itemId?.familyId) return row.itemId.familyId;
  if (row.moduleStripCount > 0) {
    return { _id: MODULE_STRIP_FALLBACK_FAMILY_ID, name: 'Module Strip' };
  }
  return {
    _id: String(row.productCode || ''),
    name: PRODUCT_NAMES[row.productCode] || `Product ${row.productCode}`,
  };
}

function reportDimensions(row) {
  if (row.dimension || row.dimensions) return row.dimension || resolveGatewayDimensions(row);

  // A legacy code's mapping may have changed since stock was posted. The
  // linked item's immutable specification preserves the size used on its receipt.
  if (row.sizeCode && row.inventoryStatus === 'POSTED' && row.itemId?.attributes) {
    const attributes = new Map(row.itemId.attributes.map(attribute => [attribute.code, attribute]));
    const dimensions = Object.fromEntries(['length', 'width', 'thickness'].map(code => {
      const attribute = attributes.get(code);
      return [code, Number(attribute?.normalizedValue ?? attribute?.valueNumber)];
    }));
    if (Object.values(dimensions).every(value => Number.isFinite(value) && value > 0)) return dimensions;
  }

  return resolveGatewayDimensions(row);
}

function shapeProduction(row) {
  const item = row.itemId || null;
  const family = productionFamily(row);
  const dimensions = reportDimensions(row);
  return {
    ...row,
    item: item || {
      _id: null,
      sku: 'UNMAPPED',
      name: `${family.name} (unmapped)`,
    },
    family,
    temperature: Number.isFinite(Number(row.temperatureValue))
      ? { value: Number(row.temperatureValue), unit: '°C' }
      : null,
    density: Number(row.densityValue) > 0
      ? { value: Number(row.densityValue), unit: 'kg/m³' }
      : null,
    dimension: dimensions ? { ...dimensions, unit: 'mm' } : null,
    packing: null,
  };
}

function accumulateRoll(grouped, key, row, shape) {
  const current = grouped.get(key) || { ...shape(row), totalRolls: 0, totalWeight: 0 };
  current.totalRolls += 1;
  current.totalWeight += Number(row.weightKg || 0);
  grouped.set(key, current);
}

function shiftGroupKey(row) {
  const dimensions = reportDimensions(row);
  const size = dimensions ? `${dimensions.length}x${dimensions.width}x${dimensions.thickness}` : row.sizeCode || '';
  return [
    row.itemId?._id, row.productCode, row.moduleStripCount > 0, row.statusOk,
    row.temperatureValue, row.densityValue, size,
  ].join(':');
}

export async function fetchproduction(start, end, companyId) {
  const grouped = new Map();
  for await (const row of productionReportCursor(productionFilter(start, end, companyId))) {
    accumulateRoll(grouped, shiftGroupKey(row), row, shapeProduction);
  }
  return [...grouped.values()].sort((left, right) => right.totalWeight - left.totalWeight);
}

export function groupShiftProduction(rows) {
  const grouped = new Map();
  for (const row of rows) accumulateRoll(grouped, shiftGroupKey(row), row, value => value);
  return [...grouped.values()].sort((left, right) => right.totalWeight - left.totalWeight);
}

function emptyProductionSummary() {
  return {
    totalUnits: 0,
    totalWeightKg: 0,
    acceptedUnits: 0,
    acceptedWeightKg: 0,
    rejectedUnits: 0,
    rejectedWeightKg: 0,
    mappedUnits: 0,
    unmappedUnits: 0,
    serializedUnits: 0,
  };
}

function countProductionRow(value, row) {
  const weight = Number(row.weightKg || 0);
  value.totalUnits += 1;
  value.totalWeightKg += weight;
  if (row.statusOk) {
    value.acceptedUnits += 1;
    value.acceptedWeightKg += weight;
  } else {
    value.rejectedUnits += 1;
    value.rejectedWeightKg += weight;
  }
  if (row.itemId?._id) value.mappedUnits += 1;
  else value.unmappedUnits += 1;
  if (row.inventorySerialNo) value.serializedUnits += 1;
}

function finishProductionSummary(summary) {
  for (const key of ['totalWeightKg', 'acceptedWeightKg', 'rejectedWeightKg']) {
    summary[key] = Number(summary[key].toFixed(3));
  }
  summary.averageWeightKg = summary.totalUnits
    ? Number((summary.totalWeightKg / summary.totalUnits).toFixed(3))
    : 0;
  summary.acceptanceRate = summary.totalUnits
    ? Number(((summary.acceptedUnits / summary.totalUnits) * 100).toFixed(2))
    : 0;
  return summary;
}

function campaignReportContext({
  campaignId,
  companyId,
  date,
  shift = 'DAY',
  quality = 'ALL',
  familyId = '',
}) {
  const range = getSelectedShiftRange(date, shift);
  const normalizedQuality = String(quality || 'ALL').trim().toUpperCase();
  if (!['ALL', 'OK', 'REJECTED'].includes(normalizedQuality)) {
    throw new Error('quality must be ALL, OK or REJECTED');
  }
  const normalizedFamilyId = String(familyId || '').trim();

  return {
    query: productionFilter(range.start, range.end, companyId, { campaignId }),
    range: {
      shift: range.shift,
      date: range.date,
      timezone: range.timezone,
      startIST: range.startIST,
      endIST: range.endIST,
    },
    appliedFilters: {
      quality: normalizedQuality,
      familyId: normalizedFamilyId || null,
    },
  };
}

export async function getCampaignProductionReport(options) {
  const { query, range, appliedFilters } = campaignReportContext(options);
  const { quality, familyId } = appliedFilters;
  const families = new Map();
  const groups = new Map();
  const summary = emptyProductionSummary();
  for await (const row of productionReportCursor(query)) {
    const family = productionFamily(row);
    const familyKey = String(family._id || '');
    if (familyKey) families.set(familyKey, {
      _id: family._id, code: family.code || '', name: family.name || 'Unnamed family',
    });
    if ((quality === 'OK' && !row.statusOk) || (quality === 'REJECTED' && row.statusOk)) continue;
    if (familyId && familyKey !== familyId) continue;
    countProductionRow(summary, row);
    accumulateRoll(groups, shiftGroupKey(row), row, shapeProduction);
  }
  return {
    range,
    appliedFilters,
    filterOptions: { families: [...families.values()].sort((left, right) => left.name.localeCompare(right.name)) },
    summary: finishProductionSummary(summary),
    grouped: [...groups.values()]
      .map(row => ({ ...row, totalWeight: Number(row.totalWeight.toFixed(3)) }))
      .sort((left, right) => right.totalWeight - left.totalWeight),
  };
}

function productionFamilyLookups(itemPath = 'itemId') {
  // Only IDs are joined when filtering by the populated family.
  return [
    { $lookup: {
      from: ItemMaster.collection.name,
      localField: itemPath, foreignField: '_id', as: '_reportItem',
      pipeline: [{ $project: { familyId: 1 } }],
    } },
    { $lookup: {
      from: ItemFamily.collection.name,
      localField: '_reportItem.familyId', foreignField: '_id', as: '_reportFamily',
      pipeline: [{ $project: { _id: 1 } }],
    } },
  ];
}

function productionFamilyFilter(familyId) {
  return [
    ...productionFamilyLookups(),
    { $match: { $expr: { $eq: [
      { $ifNull: [
        { $toString: { $arrayElemAt: ['$_reportFamily._id', 0] } },
        { $cond: [
          { $gt: ['$moduleStripCount', 0] },
          MODULE_STRIP_FALLBACK_FAMILY_ID,
          { $ifNull: [{ $toString: '$productCode' }, ''] },
        ] },
      ] },
      { $literal: familyId },
    ] } } },
  ];
}

async function resolveProductionRecordFamily(query, familyId) {
  if (!familyId) return { query };
  const isMappedFamily = /^[0-9a-f]{24}$/.test(familyId);
  const isUnmappedStrip = familyId === MODULE_STRIP_FALLBACK_FAMILY_ID;
  const productCode = isUnmappedStrip ? 4 : Number(familyId);
  const isLegacyCode = Number.isFinite(productCode) && productCode && String(productCode) === familyId;
  if (!isMappedFamily && !isUnmappedStrip && !isLegacyCode) {
    return { empty: true };
  }
  const familyQuery = isMappedFamily ? query : { ...query, productCode };
  if (!isMappedFamily && productCode === 4) {
    familyQuery.moduleStripCount = isUnmappedStrip ? { $gt: 0 } : { $not: { $gt: 0 } };
  }
  // Usually only a few distinct items exist per shift. Resolve their families
  // once before counting/paging so the page can use the normal indexed query.
  // For unusually diverse shifts fall back to the server-side join to avoid
  // large $in/$nin parameters and keep exactly the same result set.
  const candidates = await ProductionBlanketRoll.aggregate([
    { $match: ProductionBlanketRoll.find({ ...familyQuery, itemId: { $ne: null } }).cast() },
    { $group: { _id: '$itemId' } },
    { $limit: MAX_DIRECT_FAMILY_ITEM_IDS + 1 },
    ...productionFamilyLookups('_id'),
    { $project: { familyId: { $arrayElemAt: ['$_reportFamily._id', 0] } } },
  ]);
  if (candidates.length > MAX_DIRECT_FAMILY_ITEM_IDS) {
    return { query: familyQuery, familyStages: productionFamilyFilter(familyId) };
  }
  if (isMappedFamily) {
    const ids = candidates.filter(item => String(item.familyId) === familyId).map(item => item._id);
    return ids.length ? { query: { ...query, itemId: { $in: ids } } } : { empty: true };
  }
  const withMappedFamily = candidates.filter(item => item.familyId).map(item => item._id);
  if (withMappedFamily.length) familyQuery.itemId = { $nin: withMappedFamily };
  return { query: familyQuery };
}

export async function getCampaignProductionRecords({
  page = 1,
  limit = 1000,
  ...options
}) {
  const { query, range, appliedFilters } = campaignReportContext(options);
  if (appliedFilters.quality === 'OK') query.statusOk = true;
  if (appliedFilters.quality === 'REJECTED') query.statusOk = { $ne: true };
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.min(1000, Math.max(10, Number.parseInt(limit, 10) || 1000));
  const resolved = await resolveProductionRecordFamily(query, appliedFilters.familyId);
  const { familyStages, query: recordsQuery, empty } = resolved;
  const match = familyStages && { $match: ProductionBlanketRoll.find(recordsQuery).cast() };
  let total = 0;
  if (!empty) {
    total = familyStages
      ? (await ProductionBlanketRoll.aggregate([match, ...familyStages, { $count: 'total' }]))[0]?.total ?? 0
      : await ProductionBlanketRoll.countDocuments(recordsQuery);
  }
  const pages = Math.max(1, Math.ceil(total / safeLimit));
  const currentPage = Math.min(safePage, pages);
  const startIndex = (currentPage - 1) * safeLimit;
  let rows = [];
  if (total > 0) {
    if (familyStages) {
      const projection = Object.fromEntries(PRODUCTION_RECORD_FIELDS.split(' ').map(field => [field, 1]));
      rows = await ProductionBlanketRoll.aggregate([
        match, { $sort: PRODUCTION_SORT }, ...familyStages,
        { $skip: startIndex }, { $limit: safeLimit }, { $project: projection },
      ]);
      await ProductionBlanketRoll.populate(rows, {
        ...productionItemPopulation(), options: { lean: true },
      });
    } else {
      rows = await productionRowsQuery(recordsQuery, PRODUCTION_RECORD_FIELDS).skip(startIndex).limit(safeLimit);
    }
  }
  const records = rows.map(row => ({ ...shapeProduction(row), serialNo: row.inventorySerialNo || null }));

  return {
    range,
    appliedFilters,
    records,
    pagination: {
      page: currentPage,
      limit: safeLimit,
      total,
      pages,
    },
  };
}

export async function fetchproductionALL(start, end, companyId) {
  return (await productionRowsQuery(productionFilter(start, end, companyId))).map(shapeProduction);
}

export async function fetchBatchReport(start, end, companyId) {
  validateRange(start, end);
  const orders = await ProductionOrder.find({
    companyId: reportCompanyId(companyId),
    createdAt: { $gte: start, $lt: end },
  })
    .select(
      'orderNo plannedQuantity actualOutputQuantity outputUom status createdAt completedAt '
      + 'outputItemId sourceWarehouseId materials',
    )
    .populate('outputItemId', 'sku name')
    .populate('sourceWarehouseId', 'code name')
    .populate('materials.itemId', 'sku name description baseUom attributes')
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  const rows = orders.map(order => ({
    id: order._id,
    batchCode: order.orderNo,
    manufacturingDate: order.completedAt || order.createdAt,
    recordedAt: order.createdAt,
    numberOfBatches: Number(order.actualOutputQuantity || order.plannedQuantity || 0),
    campaign: order.outputItemId?.name || '-',
    campaignStatus: order.status,
    warehouse: order.sourceWarehouseId?.name || '-',
    warehouseCode: order.sourceWarehouseId?.code || '',
    totalRawKg: (order.materials || []).reduce(
      (total, line) => total + (line.uom === 'kg' ? Number(line.issuedQuantity || 0) : 0),
      0,
    ),
    materials: (order.materials || []).map(line => ({
      itemId: line.itemId?._id || line.itemId,
      name: line.itemId?.name || 'Unknown item',
      sku: line.itemId?.sku || '',
      description: line.itemId?.description || '',
      quantityPerBatch: Number(line.plannedQuantity || 0),
      perBatchUom: line.uom,
      totalQuantity: Number(line.issuedQuantity || 0),
      totalUom: line.uom,
    })),
  }));
  return {
    totalBatchRecords: rows.length,
    totalBatches: rows.reduce((total, row) => total + row.numberOfBatches, 0),
    totalRawKg: rows.reduce((total, row) => total + row.totalRawKg, 0),
    rows,
  };
}

async function reportForRange(range, companyId) {
  const [data, batchReport] = await Promise.all([
    fetchproduction(range.start, range.end, companyId),
    fetchBatchReport(range.start, range.end, companyId),
  ]);
  return { range: { startIST: range.startIST, endIST: range.endIST }, data, batchReport };
}

export function getProductionDay(date = null, companyId = null) {
  return reportForRange(getTodayDayShiftRange(date), companyId);
}

export function getProductionNight(date = null, companyId = null) {
  return reportForRange(getTodayNightShiftRange(date), companyId);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function dateTime(value) {
  return DateTime.fromISO(String(value), { setZone: true })
    .setZone(REPORT_TIMEZONE)
    .toFormat('dd LLL yyyy, hh:mm a');
}

function totals(rows) {
  return rows.reduce((value, row) => {
    const rolls = Number(row.totalRolls || 0);
    const weight = Number(row.totalWeight || 0);
    value.rolls += rolls;
    value.weight += weight;
    if (row.statusOk) {
      value.okRolls += rolls;
      value.okWeight += weight;
    } else {
      value.rejectedRolls += rolls;
      value.rejectedWeight += weight;
    }
    return value;
  }, { rolls: 0, weight: 0, okRolls: 0, okWeight: 0, rejectedRolls: 0, rejectedWeight: 0 });
}

function buildReportHtml(rows, shift, range, batchReport) {
  const total = totals(rows);
  const detailRows = rows.map((row, index) => `
    <tr>
      <td>${index + 1}</td>
      <td><strong>${escapeHtml(row.item?.name || '-')}</strong><br>${escapeHtml(row.item?.sku || '')}</td>
      <td>${escapeHtml(row.family?.name || '-')}</td>
      <td>${escapeHtml(row.temperature ? `${row.temperature.value} ${row.temperature.unit}` : '-')}</td>
      <td>${escapeHtml(row.density ? `${row.density.value} ${row.density.unit}` : '-')}</td>
      <td>${escapeHtml(row.dimension ? `${row.dimension.length} × ${row.dimension.width} × ${row.dimension.thickness} ${row.dimension.unit}` : '-')}</td>
      <td>${row.statusOk ? 'OK' : 'Rejected'}</td>
      <td>${row.totalRolls}</td>
      <td>${Number(row.totalWeight).toFixed(2)} kg</td>
    </tr>`).join('');
  const orderRows = (batchReport.rows || []).map(row => `
    <tr><td>${escapeHtml(row.batchCode)}</td><td>${escapeHtml(row.campaign)}</td><td>${escapeHtml(row.warehouse)}</td><td>${escapeHtml(row.campaignStatus)}</td><td>${row.numberOfBatches}</td><td>${row.totalRawKg.toFixed(2)} kg</td></tr>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body{font-family:Arial,sans-serif;color:#1f2937}table{width:100%;border-collapse:collapse;margin:18px 0}th,td{border:1px solid #d1d5db;padding:8px;text-align:left}th{background:#111827;color:white}.cards{display:flex;gap:12px}.card{padding:12px;background:#f3f4f6;border-radius:6px}
  </style></head><body>
    <h1>${escapeHtml(shift)} Shift Production Report</h1>
    <p>${escapeHtml(dateTime(range.startIST))} to ${escapeHtml(dateTime(range.endIST))} IST</p>
    <div class="cards"><div class="card">Total: ${total.rolls} / ${total.weight.toFixed(2)} kg</div><div class="card">OK: ${total.okRolls} / ${total.okWeight.toFixed(2)} kg</div><div class="card">Rejected: ${total.rejectedRolls} / ${total.rejectedWeight.toFixed(2)} kg</div></div>
    <h2>Gateway Production</h2><table><thead><tr><th>#</th><th>Item</th><th>Family</th><th>Temperature</th><th>Density</th><th>Size</th><th>Status</th><th>Units</th><th>Weight</th></tr></thead><tbody>${detailRows || '<tr><td colspan="9">No gateway production</td></tr>'}</tbody></table>
    <h2>Production Orders</h2><table><thead><tr><th>Order</th><th>Output</th><th>Warehouse</th><th>Status</th><th>Quantity</th><th>Raw issued</th></tr></thead><tbody>${orderRows || '<tr><td colspan="6">No production orders</td></tr>'}</tbody></table>
  </body></html>`;
}

function buildSummary(rows, shift, range, batchReport) {
  const total = totals(rows);
  return [
    `JNR ERP — ${shift} Shift Production`,
    `${dateTime(range.startIST)} to ${dateTime(range.endIST)} IST`,
    `Total: ${total.rolls} units / ${total.weight.toFixed(2)} kg`,
    `OK: ${total.okRolls} / ${total.okWeight.toFixed(2)} kg`,
    `Rejected: ${total.rejectedRolls} / ${total.rejectedWeight.toFixed(2)} kg`,
    `Production orders: ${batchReport.totalBatchRecords}`,
    `Raw issued: ${Number(batchReport.totalRawKg || 0).toFixed(2)} kg`,
  ].join('\n');
}

export async function fetchAndSendReport(timeOfDay, companyId = null, { scheduled = !companyId, date = null } = {}) {
  const shift = String(timeOfDay || '').trim().toUpperCase();
  if (!['DAY', 'NIGHT'].includes(shift)) throw new Error('shift must be DAY or NIGHT');
  const company = reportCompanyId(companyId);
  const recipientIds = await activeProductionReportRecipientIds(company);
  if (!recipientIds.length) return {
    success: true, skipped: true, emailSent: false,
    message: 'No active production report recipients are selected. Choose recipients in Settings → Production Reports.',
  };
  const report = shift === 'DAY'
    ? await getProductionDay(date, company)
    : await getProductionNight(date, company);
  if (!report.data.length && !report.batchReport.totalBatchRecords) {
    return {
      success: true,
      skipped: true,
      emailSent: false,
      message: `No ${shift} production data found`,
    };
  }
  const html = buildReportHtml(report.data, shift, report.range, report.batchReport);
  const summary = buildSummary(report.data, shift, report.range, report.batchReport);
  const reportDate = DateTime.fromISO(report.range.startIST, { setZone: true })
    .setZone(REPORT_TIMEZONE)
    .toFormat('dd-LL-yyyy');
  const reportLookupDate = DateTime.fromISO(report.range.endIST, { setZone: true }).setZone(REPORT_TIMEZONE).toISODate();
  await queueOperationsAlert({
    companyId: company, source: 'production', recipientIds, reportShift: shift, reportDate: reportLookupDate,
    key: `shift-report:${shift}:${reportDate}${scheduled ? '' : `:${randomUUID()}`}`,
    title: `JNR ERP: ${shift} Shift Production Report — ${reportDate}`,
    html, body: summary,
  });
  return {
    success: true,
    emailSent: false,
    queued: true,
    message: `${shift} report queued for email and mobile delivery`,
  };
}
