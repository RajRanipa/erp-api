import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import ItemFamily from '../models/ItemFamily.js';
import ItemMaster from '../models/ItemMaster.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import { buildCampaignOperationsSummary } from '../services/campaignOperationsSummary.js';
import {
  fetchproduction,
  fetchproductionALL,
  getCampaignProductionRecords,
  getCampaignProductionReport,
  getSelectedShiftRange,
  groupShiftProduction,
} from '../services/productionReportService.js';

const id = () => new mongoose.Types.ObjectId();

test('selected Day shift uses 07:30 to 19:30 IST on the selected date', () => {
  const range = getSelectedShiftRange('2026-09-27', 'DAY');

  assert.equal(range.date, '2026-09-27');
  assert.equal(range.start.toISOString(), '2026-09-27T02:00:00.000Z');
  assert.equal(range.end.toISOString(), '2026-09-27T14:00:00.000Z');
});

test('selected Night shift uses 19:30 IST to 07:30 IST on the next date', () => {
  const range = getSelectedShiftRange('2026-09-27', 'NIGHT');

  assert.equal(range.date, '2026-09-27');
  assert.equal(range.start.toISOString(), '2026-09-27T14:00:00.000Z');
  assert.equal(range.end.toISOString(), '2026-09-28T02:00:00.000Z');
});

test('selected shift rejects unsupported shift names', () => {
  assert.throws(
    () => getSelectedShiftRange('2026-09-27', 'EVENING'),
    /shift must be DAY or NIGHT/,
  );
});

test('shift summaries merge matching direct and legacy sizes and separate dimensionless products', () => {
  const blanket = { productCode: 1, statusOk: true, temperatureValue: 1260, densityValue: 128, weightKg: 4 };
  const unsized = { statusOk: false, temperatureValue: 1260, densityValue: 0, weightKg: 2 };
  const direct = { length: 7300, width: 610, thickness: 8 };
  const grouped = groupShiftProduction([
    { ...blanket, sizeCode: 9 },
    { ...blanket, dimensions: direct },
    { ...blanket, dimensions: { ...direct, thickness: 13 } },
    { ...unsized, productCode: 5, sizeCode: 0 },
    { ...unsized, productCode: 5 },
    { ...unsized, productCode: 2 },
    { ...blanket, sizeCode: 99 },
    { ...blanket, sizeCode: 98 },
  ]);
  assert.deepEqual(grouped.map(row => [row.productCode, row.sizeCode, row.totalRolls]), [
    [1, 9, 2], [1, undefined, 1], [5, 0, 2], [1, 99, 1], [1, 98, 1], [2, undefined, 1],
  ]);
});

test('campaign roll pages and streamed reports preserve legacy outcomes on MongoDB', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 30000,
}, async (t) => {
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_report_${id()}?replicaSet=orient_dispatch_test`, {
    serverSelectionTimeoutMS: 5000, autoIndex: false, monitorCommands: true,
  });
  try {
    const companyId = id();
    const campaignId = id();
    const familyId = id();
    const itemId = id();
    const missingItemFamilyId = id();
    const filters = { campaignId, companyId, date: '2026-09-27', shift: 'DAY' };
    const { start, end } = getSelectedShiftRange(filters.date, filters.shift);
    const rollCount = 2800;
    await ItemFamily.collection.insertOne({ _id: familyId, code: 'BLANKET', name: 'Ceramic Fibre Blanket' });
    await ItemMaster.collection.insertMany([
      { _id: itemId, familyId, sku: 'FG-1', name: 'Orewool blanket', attributes: [{ value: 128 }], baseUom: 'nos' },
      { _id: missingItemFamilyId, familyId: id(), sku: 'FG-2', name: 'Deleted family', attributes: [] },
    ]);
    await ProductionBlanketRoll.createIndexes();
    const first = {
      companyId, campaign: campaignId, at: start, gatewayId: 'fixture', weightKg: 14.25,
      statusOk: true, productCode: 1, temperatureValue: 1260, densityValue: 128,
      sizeCode: 1, scaleNo: 1, inventoryStatus: 'POSTED',
    };
    const sample = Array.from({ length: rollCount }, (_, index) => ({
      ...first,
      _id: id(), recordId: `roll-${index}`,
      at: new Date(start.valueOf() + Math.floor(index / 2) * 1000),
      weightKg: [2.5005, 0.3001, 13.2145][index % 3],
      ...(index % 7 === 0 ? { statusOk: false } : {}),
      ...(index % 11 === 0 ? { inventorySerialNo: `roll-serial-${index}` } : {}),
      ...(index % 13 === 0 ? { itemId: id(), productCode: 2 }
        : index % 17 === 0 ? { itemId: missingItemFamilyId }
          : index % 23 !== 0 ? { itemId } : {}),
    }));
    await ProductionBlanketRoll.collection.insertMany([
      ...sample,
      { ...first, companyId: id(), recordId: 'other-tenant' },
      { ...first, campaign: id(), recordId: 'other-campaign' },
      { ...first, at: end, recordId: 'next-shift' },
    ]);
    const pagePlan = await ProductionBlanketRoll.find({
      companyId, campaign: campaignId, at: { $gte: start, $lt: end },
    }).sort({ at: 1, _id: 1 }).limit(10).explain('executionStats');
    assert.match(JSON.stringify(pagePlan.queryPlanner.winningPlan), /company_campaign_shift_roll_order/);
    assert.ok(pagePlan.executionStats.totalDocsExamined <= 10);

    const legacyRows = (await fetchproductionALL(start, end, companyId))
      .filter(row => String(row.campaign) === String(campaignId));
    assert.equal(legacyRows.length, rollCount);
    const firstPage = await getCampaignProductionRecords({ ...filters, page: 1, limit: 10 });
    assert.deepEqual(firstPage.records, legacyRows.slice(0, 10).map(row => ({
      ...row, serialNo: row.inventorySerialNo || null,
    })));
    assert.deepEqual(firstPage.pagination, { page: 1, limit: 10, total: rollCount, pages: 280 });
    const fetchAllSamples = [];
    const pageSamples = [];
    const client = mongoose.connection.getClient();
    const findLimits = [];
    const trackLimits = ({ commandName, command }) => {
      if (commandName === 'find' && command.find === ProductionBlanketRoll.collection.name) {
        findLimits.push(command.limit);
      }
    };
    client.on('commandStarted', trackLimits);
    for (let sample = 0; sample < 5; sample += 1) {
      const legacyStarted = performance.now();
      await fetchproductionALL(start, end, companyId);
      fetchAllSamples.push(performance.now() - legacyStarted);
      const pageStarted = performance.now();
      await getCampaignProductionRecords({ ...filters, page: 1, limit: 10 });
      pageSamples.push(performance.now() - pageStarted);
    }
    client.off('commandStarted', trackLimits);
    assert.deepEqual(findLimits, [undefined, 10, undefined, 10, undefined, 10, undefined, 10, undefined, 10]);
    const median = values => values.sort((a, b) => a - b)[2].toFixed(1);
    t.diagnostic(`Seeded ${rollCount} rolls: fetch-all baseline ${median(fetchAllSamples)} ms; 10-row DB page ${median(pageSamples)} ms (localhost, median of 5 warm runs)`);

    for (const [quality, familyFilter] of [['ALL', String(familyId)], ['REJECTED', '1'], ['OK', '2'], ['ALL', 'no-such-family']]) {
      const matched = legacyRows.filter(row => (
        (quality === 'ALL' || (quality === 'OK' ? row.statusOk : !row.statusOk))
        && String(row.family._id) === familyFilter
      ));
      const report = await getCampaignProductionReport({ ...filters, quality, familyId: familyFilter });
      const lastPage = await getCampaignProductionRecords({ ...filters, quality, familyId: familyFilter, page: 1e9, limit: 10 });
      const pages = Math.max(1, Math.ceil(matched.length / 10));
      assert.deepEqual(lastPage.pagination, { page: pages, limit: 10, total: matched.length, pages });
      assert.deepEqual(lastPage.records, matched.slice((pages - 1) * 10).map(row => ({
        ...row, serialNo: row.inventorySerialNo || null,
      })));
      assert.deepEqual(report.filterOptions.families.map(row => String(row._id)), ['1', '2', String(familyId)]);
      assert.equal(report.records, undefined);
      assert.equal(report.pagination, undefined);
      assert.equal(report.summary.totalUnits, matched.length);
      assert.equal(report.summary.totalWeightKg, Number(matched.reduce((sum, row) => sum + row.weightKg, 0).toFixed(3)));
      assert.equal(report.summary.serializedUnits, matched.filter(row => row.inventorySerialNo).length);
      const oldGroups = new Map();
      for (const row of matched) {
        const key = [row.item?._id || 'unmapped', row.productCode, row.statusOk, row.temperatureValue, row.densityValue, row.sizeCode].join(':');
        const group = oldGroups.get(key) ?? { ...row, totalRolls: 0, totalWeight: 0 };
        group.totalRolls += 1;
        group.totalWeight += row.weightKg;
        oldGroups.set(key, group);
      }
      assert.deepEqual(report.grouped, [...oldGroups.values()]
        .map(row => ({ ...row, totalWeight: Number(row.totalWeight.toFixed(3)) }))
        .sort((a, b) => b.totalWeight - a.totalWeight));
    }
    assert.deepEqual(await fetchproduction(start, end, companyId), groupShiftProduction(await fetchproductionALL(start, end, companyId)));

    const diverseCampaign = id();
    await ProductionBlanketRoll.collection.insertMany(Array.from({ length: 2002 }, (_, index) => ({
      ...first, campaign: diverseCampaign, recordId: `diverse-${index}`, itemId: index === 0 ? itemId : id(),
    })));
    const largeFamilyPage = await getCampaignProductionRecords({
      ...filters, campaignId: diverseCampaign, familyId, page: 1, limit: 10,
    });
    assert.equal(largeFamilyPage.pagination.total, 1);
    assert.equal(largeFamilyPage.records[0].item.sku, 'FG-1');
    const largeLegacyPage = await getCampaignProductionRecords({
      ...filters, campaignId: diverseCampaign, familyId: '1', page: 1, limit: 10,
    });
    assert.equal(largeLegacyPage.pagination.total, 2001);
    assert.equal(largeLegacyPage.records[0].item.sku, 'UNMAPPED');

    const stripCampaign = id();
    const stripFamily = id();
    const stripItem = id();
    await ItemFamily.collection.insertOne({ _id: stripFamily, code: 'MODULE_STRIP', name: 'Module Strip' });
    await ItemMaster.collection.insertOne({
      _id: stripItem, companyId, familyId: stripFamily, sku: 'STRIP-1', name: 'Module Strip 1260', baseUom: 'nos',
    });
    const codeFour = { ...first, campaign: stripCampaign, productCode: 4 };
    await ProductionBlanketRoll.collection.insertMany([
      { ...codeFour, recordId: 'legacy-module', inventoryStatus: 'PENDING_MAPPING' },
      { ...codeFour, recordId: 'pending-strip', moduleStripCount: 2, inventoryStatus: 'PENDING_MAPPING' },
      { ...codeFour, recordId: 'posted-strip', moduleStripCount: 2, itemId: stripItem, weightKg: 18.5 },
    ]);
    const stripFilters = { ...filters, campaignId: stripCampaign };
    const stripReport = await getCampaignProductionReport(stripFilters);
    assert.deepEqual(stripReport.grouped.map(row => [row.item.name, row.totalRolls]), [
      ['Module Strip 1260', 1], ['Module (unmapped)', 1], ['Module Strip (unmapped)', 1],
    ]);
    for (const [filter, recordId] of [
      ['4', 'legacy-module'], ['MODULE_STRIP', 'pending-strip'], [String(stripFamily), 'posted-strip'],
    ]) {
      const page = await getCampaignProductionRecords({ ...stripFilters, familyId: filter });
      assert.deepEqual(page.records.map(row => row.recordId), [recordId]);
    }
    const operations = await buildCampaignOperationsSummary({
      companyId, campaign: { _id: stripCampaign, startDate: start, status: 'RUNNING' },
    });
    assert.deepEqual(operations.outputs.map(row => [row.type, row.uom, row.quantity, row.weightKg]), [
      ['MODULE_STRIP', 'nos', 2, 14.25], ['MODULE_STRIP', 'nos', 2, 18.5], ['MODULE', 'nos', 1, 14.25],
    ]);

    const dimensionCampaign = id();
    const historicalItem = id();
    const historicalSize = { length: 8000, width: 600, thickness: 30 };
    await ItemMaster.collection.insertOne({
      _id: historicalItem, companyId, familyId, sku: 'OLD-SIZE', name: 'Historical blanket',
      attributes: Object.entries(historicalSize).map(([code, value]) => ({ code, normalizedValue: String(value) })),
    });
    const { sizeCode, ...directRecord } = { ...first, campaign: dimensionCampaign };
    const eightMillimetres = { length: 7300, width: 610, thickness: 8 };
    await ProductionBlanketRoll.collection.insertMany([
      { ...directRecord, recordId: 'legacy-eight', sizeCode: 9, itemId },
      { ...directRecord, recordId: 'direct-eight', dimensions: eightMillimetres, itemId,
        basePackingNeedsReview: true, packingChoiceCode: 232, unitsPerPack: 2, packingSelection: { status: 'REVIEW_REQUIRED' } },
      { ...directRecord, recordId: 'custom-length', dimensions: { ...eightMillimetres, length: 7550 } },
      { ...directRecord, recordId: 'legacy-posted-old-size', sizeCode: 8, itemId: historicalItem },
    ]);
    const dimensionFilters = { ...filters, campaignId: dimensionCampaign };
    const page = await getCampaignProductionRecords(dimensionFilters);
    const review = page.records.find(row => row.recordId === 'direct-eight');
    assert.equal(review.basePackingNeedsReview, true);
    assert.deepEqual([review.packingChoiceCode, review.unitsPerPack, review.packingSelection?.status],
      [232, 2, 'REVIEW_REQUIRED']);
    assert.deepEqual(page.records.map(row => [row.recordId, row.dimension]), [
      ['legacy-eight', { ...eightMillimetres, unit: 'mm' }],
      ['direct-eight', { ...eightMillimetres, unit: 'mm' }],
      ['custom-length', { ...eightMillimetres, length: 7550, unit: 'mm' }],
      ['legacy-posted-old-size', { ...historicalSize, unit: 'mm' }],
    ]);
    const dimensionReport = await getCampaignProductionReport(dimensionFilters);
    assert.deepEqual(dimensionReport.grouped.map(row => [row.dimension.length, row.dimension.thickness, row.totalRolls]), [
      [7300, 8, 2], [7550, 8, 1], [8000, 30, 1],
    ]);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
