import { DateTime } from 'luxon';
import InventoryBalance from '../models/InventoryBalance.js';
import DispatchOrder from '../models/DispatchOrder.js';
import SalesOrder from '../models/SalesOrder.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import { gatewayQuantityForItem } from './gatewayInventoryService.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SHIFT_MS = DAY_MS / 2;
const FACTORY_ZONE = 'Asia/Kolkata';
// The existing day and night shifts start at 07:30 and 19:30 IST.
const FIRST_SHIFT_OFFSET_MS = 2 * 60 * 60 * 1000;
const CAMPAIGN_GRADES = ['1260', 'INTERMEDIATE', '1425'];
const OUTPUT_TYPES = ['BLANKET', 'BULK', 'ET', 'NC', 'MODULE_STRIP', 'MODULE'];
const LINE_OUTPUT_TYPES = new Set(['BLANKET', 'BULK', 'ET', 'NC']);
const OUTPUT_LABELS = {
  BLANKET: 'Blanket', BULK: 'Bulk fibre', ET: 'ET', NC: 'NC blanket',
  MODULE_STRIP: 'Module Strip', MODULE: 'Module',
};
const OUTPUT_UNITS = { BLANKET: 'roll', BULK: 'bag', ET: 'kg', NC: 'roll' };
const TARGET_OUTPUT_TYPES = new Set(['BLANKET', 'BULK', 'MODULE_STRIP', 'MODULE']);

const code = value => String(value ?? '').trim().toUpperCase();
const unit = value => String(value ?? '').trim().toLowerCase();
const idOf = value => value?._id ?? value ?? null;
const keyOf = value => String(idOf(value) ?? '');
const round = value => Number(value.toFixed(6));
const finite = value => value !== null && value !== undefined && value !== ''
  && Number.isFinite(Number(value)) ? Number(value) : null;

function dateOf(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function factoryDayStart(value) {
  const date = dateOf(value);
  if (!date) return null;
  const day = DateTime.fromJSDate(date, { zone: 'utc' }).toISODate();
  return DateTime.fromISO(day, { zone: FACTORY_ZONE }).toJSDate();
}

function classifyGatewayOutput(row) {
  switch (Number(row.productCode)) {
    case 1: return row.statusOk === true ? 'BLANKET' : row.statusOk === false ? 'NC' : null;
    case 2: return row.statusOk === true ? 'BULK' : null;
    case 4: return row.statusOk === true ? (row.moduleStripCount > 0 ? 'MODULE_STRIP' : 'MODULE') : null;
    case 5: return 'ET';
    default: return null; // Board and unrelated observations use a different workflow.
  }
}

function referenceKeys(row) {
  const { gatewayId, recordId, scaleNo, inventorySerialNo } = row;
  return [
    row._id, inventorySerialNo, recordId,
    gatewayId && recordId && scaleNo != null ? `${gatewayId}:${recordId}:${scaleNo}` : null,
  ].map(code).filter(Boolean);
}

function shiftKey(output) {
  if (!LINE_OUTPUT_TYPES.has(output.type) || !output.grade || !output.at) return null;
  const shift = Math.floor((output.at.getTime() - FIRST_SHIFT_OFFSET_MS) / SHIFT_MS);
  return `${output.type}:${output.grade}:${shift}`;
}

function shapeManualOutput(entry) {
  const type = code(entry.outputType);
  const uom = type === 'NC' ? 'roll' : unit(entry.uom) || OUTPUT_UNITS[type] || 'nos';
  const quantity = finite(entry.quantity) ?? (uom === 'kg' ? finite(entry.weightKg) : null);
  return {
    type, grade: code(entry.grade) || null, itemId: idOf(entry.itemId),
    name: entry.name || OUTPUT_LABELS[type], sku: entry.sku || '',
    uom, quantity, weightKg: finite(entry.weightKg) ?? (uom === 'kg' ? quantity : null),
    at: dateOf(entry.at),
  };
}

function shapeGatewayOutput(row, type, grade) {
  const item = row.itemId;
  const defaultUom = OUTPUT_UNITS[type] || 'nos';
  let uom = type === 'NC' ? 'roll' : unit(item?.baseUom) || defaultUom;
  const weightKg = finite(row.weightKg);
  const fallbackQuantity = type === 'MODULE_STRIP' ? row.moduleStripCount : 1;
  let quantity = uom === 'kg' ? weightKg : fallbackQuantity;
  let itemId = idOf(item);
  if (weightKg > 0 && item && type !== 'NC') {
    try {
      quantity = gatewayQuantityForItem(weightKg, item, row.moduleStripCount);
    } catch (error) {
      if (error.code !== 'GATEWAY_UOM_MISMATCH') throw error;
      // Keep physical output visible if an old mapping uses a unit the gateway cannot post.
      itemId = null;
      uom = defaultUom;
      quantity = uom === 'kg' ? weightKg : fallbackQuantity;
    }
  }
  return {
    type, grade, itemId, name: (itemId && item?.name) || OUTPUT_LABELS[type],
    sku: (itemId && item?.sku) || '',
    uom, quantity, weightKg, at: dateOf(row.at),
  };
}

function addOutput(groups, produced, output) {
  const { type, grade, itemId, name, sku, uom, quantity, weightKg } = output;
  const itemKey = keyOf(itemId);
  const key = JSON.stringify([type, grade, itemKey, uom]);
  const group = groups.get(key) ?? {
    type, grade, itemId, name, sku, uom, quantity: 0, weightKg: null,
    weighedRecords: 0, missingWeightRecords: 0,
  };
  group.quantity += quantity ?? 0;
  if (weightKg === null) {
    group.missingWeightRecords += 1;
  } else {
    group.weightKg = (group.weightKg ?? 0) + weightKg;
    group.weighedRecords += 1;
  }
  groups.set(key, group);
  if (itemKey && TARGET_OUTPUT_TYPES.has(type) && quantity > 0) {
    const key = JSON.stringify([itemKey, uom]);
    produced.set(key, (produced.get(key) ?? 0) + quantity);
  }
}

async function summariseOutput({ companyId, campaign, entries }) {
  const grades = entries.filter(entry => entry.type === 'GRADE' && CAMPAIGN_GRADES.includes(code(entry.grade)));
  const manual = entries
    .filter(entry => entry.type === 'OUTPUT' && OUTPUT_TYPES.includes(code(entry.outputType)))
    .map(entry => ({ entry, output: shapeManualOutput(entry) }));
  const requestedShifts = new Set(manual.map(({ output }) => shiftKey(output)).filter(Boolean));
  const selectedReferences = new Set(manual.flatMap(({ entry }) =>
    [entry.gatewayRef, entry.reference].map(code).filter(Boolean)));

  const groups = new Map();
  const produced = new Map();
  const observedShifts = new Set();
  const observedReferences = new Map();
  const coverage = {
    gatewayRecords: 0, unmappedGatewayRecords: 0, ignoredGatewayRecords: 0,
    manualIncluded: 0, manualWithheld: 0, manualMatched: 0, manualNeedsReview: 0, manualReconciled: 0,
    mixBatches: entries.filter(entry => entry.type === 'MIX').length,
    gradeChanges: grades.length, gradeMismatches: 0,
  };
  const rows = ProductionBlanketRoll.find({ companyId, campaign: campaign._id })
    .select('gatewayId recordId at productCode moduleStripCount temperatureValue scaleNo weightKg statusOk itemId inventorySerialNo')
    .sort({ at: 1, _id: 1 })
    .populate({ path: 'itemId', match: { companyId }, select: 'name sku baseUom' })
    .lean().cursor({ batchSize: 256 });
  let gradeIndex = 0;
  let lineGrade = null;
  for await (const row of rows) {
    coverage.gatewayRecords += 1;
    const type = classifyGatewayOutput(row);
    if (selectedReferences.size) {
      for (const ref of referenceKeys(row)) {
        if (selectedReferences.has(ref)) observedReferences.set(ref, {
          recordId: String(row.recordId || row._id), type,
        });
      }
    }
    if (!type) {
      coverage.ignoredGatewayRecords += 1;
      continue;
    }
    const at = dateOf(row.at);
    while (at && gradeIndex < grades.length) {
      const effectiveAt = dateOf(grades[gradeIndex].at);
      if (effectiveAt && effectiveAt > at) break;
      if (effectiveAt) lineGrade = code(grades[gradeIndex].grade);
      gradeIndex += 1;
    }
    const temperature = finite(row.temperatureValue);
    const recordedGrade = temperature > 0 ? String(temperature) : null;
    const activeGrade = at && LINE_OUTPUT_TYPES.has(type) ? lineGrade : null;
    const mismatch = activeGrade && activeGrade !== 'INTERMEDIATE'
      && (recordedGrade === '1260' || recordedGrade === '1425') && activeGrade !== recordedGrade;
    if (mismatch) coverage.gradeMismatches += 1;
    const grade = mismatch ? recordedGrade : activeGrade ?? recordedGrade;
    const output = shapeGatewayOutput(row, type, grade);
    if (!output.itemId) coverage.unmappedGatewayRecords += 1;
    addOutput(groups, produced, output);

    const shift = shiftKey(output);
    if (requestedShifts.has(shift)) observedShifts.add(shift);
  }

  const withheldManualOutputs = [];
  for (const { entry, output } of manual) {
    const gatewayMatch = [entry.gatewayRef, entry.reference]
      .map(ref => observedReferences.get(code(ref))).find(Boolean);
    const possibleDuplicate = observedShifts.has(shiftKey(output));
    const reconciled = possibleDuplicate && (entry.outputInventoryTransactionId || dateOf(entry.reconciledAt));
    if (gatewayMatch || (possibleDuplicate && !reconciled)) {
      coverage.manualWithheld += 1;
      if (gatewayMatch) coverage.manualMatched += 1;
      else coverage.manualNeedsReview += 1;
      withheldManualOutputs.push({
        entryId: entry._id ?? null, ...output, reference: entry.reference || null,
        gatewayRef: entry.gatewayRef || null, gatewayRecordId: gatewayMatch?.recordId ?? null,
        gatewayOutputType: gatewayMatch?.type ?? null,
        reason: gatewayMatch ? 'MATCHED_GATEWAY' : 'POSSIBLE_DUPLICATE',
      });
      continue;
    }
    if (reconciled) coverage.manualReconciled += 1;
    coverage.manualIncluded += 1;
    addOutput(groups, produced, output);
  }

  const outputs = [...groups.values()].map(row => ({
    ...row, quantity: round(row.quantity), weightKg: row.weightKg === null ? null : round(row.weightKg),
  })).sort((left, right) => OUTPUT_TYPES.indexOf(left.type) - OUTPUT_TYPES.indexOf(right.type)
    || gradeOrder(left.grade) - gradeOrder(right.grade)
    || String(left.grade ?? '').localeCompare(String(right.grade ?? ''))
    || String(left.name ?? '').localeCompare(String(right.name ?? '')));
  const totalFibreKg = round([...groups.values()]
    .filter(row => row.type !== 'MODULE')
    .reduce((sum, row) => sum + (row.weightKg ?? 0), 0));
  return { outputs, totalFibreKg, produced, coverage, withheldManualOutputs };
}

function gradeOrder(grade) {
  const order = CAMPAIGN_GRADES.indexOf(grade);
  return order < 0 ? CAMPAIGN_GRADES.length : order;
}

function summariseMaterials(entries) {
  const materials = new Map();
  let approvedShortsKg = 0;
  for (const entry of entries) {
    if (entry.type !== 'MIX') continue;
    const grade = code(entry.grade) || null;
    approvedShortsKg += finite(entry.approvedShortsKg) ?? 0;
    for (const material of entry.materials || []) {
      const itemId = idOf(material.itemId);
      const family = code(material.family);
      const weightKg = finite(material.weightKg);
      if (weightKg === null || weightKg < 0) continue;
      const key = JSON.stringify([grade, keyOf(itemId) || material.sku || `${family}:${material.name}`]);
      const total = materials.get(key) || {
        itemId, name: material.name || material.sku || family || 'Material',
        sku: material.sku || '', family, grade, chemicalGrade: material.chemicalGrade, weightKg: 0,
      };
      total.weightKg += weightKg;
      materials.set(key, total);
    }
  }
  const rows = [...materials.values()].map(row => ({ ...row, weightKg: round(row.weightKg) }));
  rows.sort((left, right) => gradeOrder(left.grade) - gradeOrder(right.grade)
    || left.name.localeCompare(right.name));
  return {
    materials: rows,
    totalMaterialsKg: round(rows.reduce((sum, row) => sum + row.weightKg, 0)),
    actualShortsKg: round(rows.filter(row => row.family === 'SHORTS').reduce((sum, row) => sum + row.weightKg, 0)),
    approvedShortsKg: round(approvedShortsKg),
  };
}

function summariseElectricity(entries) {
  const readings = entries.filter(entry => entry.type === 'METER'
    && dateOf(entry.at) && finite(entry.kwh) !== null && Number(entry.kwh) >= 0);
  const startIndex = readings.findIndex(entry => entry.meterRole === 'START');
  const endIndex = readings.findIndex((entry, index) => entry.meterRole === 'END' && index > startIndex);
  const start = readings[startIndex];
  const end = readings[endIndex];
  const latest = readings.at(-1);
  const usedThrough = end ?? latest;
  const span = start ? readings.slice(startIndex, end ? endIndex + 1 : undefined) : [];
  const readingDecreased = span.some((entry, index) => index > 0 && Number(entry.kwh) < Number(span[index - 1].kwh));
  return {
    startKwh: finite(start?.kwh), endKwh: finite(end?.kwh), latestKwh: finite(latest?.kwh),
    usedKwh: start && usedThrough && usedThrough !== start && !readingDecreased
      ? round(Number(usedThrough.kwh) - Number(start.kwh)) : null,
    startAt: dateOf(start?.at), endAt: dateOf(end?.at), latestAt: dateOf(latest?.at),
    readingCount: readings.length, readingDecreased,
  };
}

function summariseDowntime(entries, campaign, electricity, now) {
  let pausedAt = null;
  let completeDurationMs = 0;
  const meterEnd = electricity.endAt?.getTime() ?? null;
  const stopAt = Math.min(meterEnd ?? now, now);
  for (const entry of entries) {
    if (!['PAUSE', 'RESUME'].includes(entry.type)) continue;
    const when = dateOf(entry.at)?.getTime();
    if (when == null || when > stopAt) continue;
    if (entry.type === 'PAUSE' && pausedAt === null) pausedAt = when;
    if (entry.type === 'RESUME' && pausedAt !== null) {
      completeDurationMs += Math.max(0, when - pausedAt);
      pausedAt = null;
    }
  }
  const open = pausedAt !== null && meterEnd === null;
  const latestPauseDurationMs = pausedAt !== null && (meterEnd !== null || campaign.status === 'RUNNING')
    ? Math.max(0, stopAt - pausedAt) : 0;
  return {
    minutes: round((completeDurationMs + latestPauseDurationMs) / (60 * 1000)),
    open, openSince: open ? new Date(pausedAt) : null,
  };
}

function dispatchWindow(campaign, electricity, now) {
  const start = electricity.startAt ?? factoryDayStart(campaign.startDate);
  const endDay = factoryDayStart(campaign.endDate);
  const dateEnd = endDay && campaign.status !== 'RUNNING' ? endDay.getTime() + DAY_MS : null;
  const meterEnd = electricity.endAt?.getTime();
  const end = Math.min(meterEnd ?? dateEnd ?? now, now);
  const endSource = meterEnd === end ? 'METER' : dateEnd === end ? 'CAMPAIGN_DATE' : 'NOW';
  return {
    start, end: new Date(end),
    endInclusive: endSource !== 'CAMPAIGN_DATE',
    startSource: electricity.startAt ? 'METER' : 'CAMPAIGN_DATE', endSource,
    scope: 'COMPANY_COMPLETED_DISPATCH_ACTIVITY',
  };
}

const lineQuantityStages = (itemIds, quantity = '$lines.quantity') => [
  { $unwind: '$lines' },
  { $match: { 'lines.itemId': { $in: itemIds } } },
  { $group: { _id: '$lines.itemId', quantity: { $sum: quantity } } },
];

async function targetBalances(companyId, targets, window) {
  const { companyId: company, itemId: { $in: itemIds } } = InventoryBalance.find({
    companyId, itemId: { $in: targets.map(target => idOf(target.itemId)).filter(Boolean) },
  }).cast();
  if (!itemIds.length) return { onHand: [], committed: [], dispatched: [] };

  const [onHand, committed, dispatched] = await Promise.all([
    InventoryBalance.aggregate([
      { $match: {
        companyId: company, itemId: { $in: itemIds }, qualityStatus: 'AVAILABLE',
        processStatus: { $in: ['AVAILABLE', 'PACKED'] }, onHand: { $gt: 0 },
      } },
      { $group: { _id: '$itemId', quantity: { $sum: '$onHand' } } },
    ]),
    SalesOrder.aggregate([
      { $match: { companyId: company, cancelledAt: null, 'lines.itemId': { $in: itemIds } } },
      { $lookup: {
        from: DispatchOrder.collection.name, localField: 'dispatchOrderId', foreignField: '_id', as: 'fulfilled',
        pipeline: [{ $match: { companyId: company, status: 'COMPLETED' } }, { $project: { _id: 1 } }],
      } },
      // Legacy orders had one all-or-nothing load and no per-line progress.
      { $match: { $or: [{ hasAssignableQuantity: { $exists: true } }, { 'fulfilled.0': { $exists: false } }] } },
      ...lineQuantityStages(itemIds, { $subtract: ['$lines.quantity', { $ifNull: ['$lines.dispatchedQuantity', 0] }] }),
    ]),
    window.start && window.start <= window.end ? DispatchOrder.aggregate([
      { $match: {
        companyId: company, status: 'COMPLETED', 'lines.itemId': { $in: itemIds },
        completedAt: { $gte: window.start, [window.endInclusive ? '$lte' : '$lt']: window.end },
      } },
      ...lineQuantityStages(itemIds),
    ]) : [],
  ]);
  return { onHand, committed, dispatched };
}

const quantityIndex = rows => new Map(rows.map(row => [keyOf(row._id), row.quantity]));
const activeEntriesOf = entries => entries.filter(entry => entry.active !== false && !entry.voidedAt);

export function buildCampaignTimelineSummary(campaign, entries, now = Date.now()) {
  const activeEntries = activeEntriesOf(entries);
  const electricity = summariseElectricity(activeEntries);
  return { electricity, downtime: summariseDowntime(activeEntries, campaign, electricity, now) };
}

export async function buildCampaignOperationsSummary({ companyId, campaign, targets = [], entries = [] }) {
  const activeEntries = activeEntriesOf(entries);
  const now = Date.now();
  const { electricity, downtime } = buildCampaignTimelineSummary(campaign, activeEntries, now);
  const dispatchActivity = dispatchWindow(campaign, electricity, now);
  const [{ outputs, totalFibreKg, produced, coverage, withheldManualOutputs }, balances] = await Promise.all([
    summariseOutput({ companyId, campaign, entries: activeEntries }),
    targetBalances(companyId, targets, dispatchActivity),
  ]);
  const onHand = quantityIndex(balances.onHand);
  const committed = quantityIndex(balances.committed);
  const dispatched = quantityIndex(balances.dispatched);
  return {
    outputs, totalFibreKg, ...summariseMaterials(activeEntries), electricity, downtime, coverage,
    withheldManualOutputs, dispatchActivity,
    targets: targets.map(target => {
      const key = keyOf(target.itemId);
      const producedQuantity = produced.get(JSON.stringify([key, unit(target.uom)])) ?? 0;
      const quantity = finite(target.quantity) ?? 0;
      const outputTracked = target.type !== 'BOARD';
      return {
        itemId: idOf(target.itemId), sku: target.sku || '', name: target.name || '', uom: target.uom, type: target.type,
        baseUom: target.uom, priority: target.priority, attributes: target.attributes, familyId: target.familyId,
        quantity, produced: outputTracked ? round(producedQuantity) : null, onHand: round(onHand.get(key) ?? 0),
        committed: round(committed.get(key) ?? 0), dispatched: round(dispatched.get(key) ?? 0),
        remaining: outputTracked ? round(Math.max(0, quantity - producedQuantity)) : null,
      };
    }),
  };
}
