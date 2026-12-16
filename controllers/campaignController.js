import mongoose from 'mongoose';
import { DateTime } from 'luxon';
import Campaign from '../models/Campaign.js';
import CampaignOperationEntry from '../models/CampaignOperationEntry.js';
import GatewayIngestBatch from '../models/GatewayIngestBatch.js';
import InventoryLot from '../models/InventoryLot.js';
import InventorySerial from '../models/InventorySerial.js';
import ProductionBlanketRoll from '../models/ProductionBlanketRoll.js';
import {
  getCampaignProductionRecords,
  getCampaignProductionReport,
} from '../services/productionReportService.js';
import { AppError, handleError } from '../utils/errorHandler.js';
import { FACTORY_TIME_ZONE } from '../utils/factoryDate.js';

const companyIdFromRequest = req =>
  req.user?.companyId || req.user?.company?._id || req.user?.company;

// --- helpers ---------------------------------------------------------------
function normalizeDate(d) {
  if (!d) return null;
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return null;
  // strip time for date-only comparisons
  x.setHours(0, 0, 0, 0);
  return x;
}

function utcCalendarDate(date) {
  const day = DateTime.fromISO(date, { zone: 'UTC' });
  return day.isValid && day.year >= 1 ? day.toJSDate() : null;
}

function normalizeCreateDate(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return utcCalendarDate(value);
  }
  const legacyDate = normalizeDate(value);
  return legacyDate ? utcCalendarDate(DateTime.fromJSDate(legacyDate).toISODate()) : null;
}

function factoryToday() {
  return utcCalendarDate(DateTime.now().setZone(FACTORY_TIME_ZONE).toISODate());
}

function runningCampaignConflict(err) {
  if (err.code === 11000 && (err.keyValue?.status === 'RUNNING' || err.keyPattern?.status)) {
    return new AppError('A campaign is already running. Complete it before starting another.', {
      statusCode: 409, code: 'CAMPAIGN_ALREADY_RUNNING',
    });
  }
  return err;
}

export function validateCampaign(req, res, next) {
  const { name, startDate, endDate, status } = req.body || {};

  const errors = {};
  const creating = req.method === 'POST';
  const normalize = creating ? normalizeCreateDate : normalizeDate;
  const start = normalize(startDate);
  const end = normalize(endDate);
  const today = creating ? factoryToday() : normalizeDate(new Date());

  if (!name || !String(name).trim()) errors.name = 'Name is required';

  const allowedStatuses = ['PLANNED', 'RUNNING', 'COMPLETED'];
  if (!status || !allowedStatuses.includes(status)) {
    errors.status = `Status must be one of: ${allowedStatuses.join(', ')}`;
  }

  // Basic presence/validity
  if (!startDate) errors.startDate = 'Start Date is required';
  else if (!start) errors.startDate = 'Start Date is invalid';

  if (endDate && !end) {
    errors.endDate = 'End Date is invalid';
  }

  if (Object.keys(errors).length) {
    return res.status(400).json({ success: false, errors });
  }

  const isPast = (d) => d && d.getTime() < today.getTime();
  const isFuture = (d) => d && d.getTime() > today.getTime();

  // Cross-field rule
  if (start && end && end.getTime() < start.getTime()) {
    return res.status(400).json({ success: false, errors: { endDate: 'End Date cannot be before Start Date' } });
  }

  if (creating) {
    // On create we enforce PLANNED-like rules by default
    if (isPast(start)) {
      return res.status(400).json({ success: false, errors: { startDate: 'Start Date cannot be in the past' } });
    }
    // End date allowed in future on create; if provided, it must be >= start (already checked)
  } else {
    // mode === 'edit' : rules differ by target status
    if (status === 'PLANNED') {
      if (isPast(start)) {
        return res.status(400).json({ success: false, errors: { startDate: 'Start Date cannot be in the past for PLANNED' } });
      }
      // end can be today/future; already validated vs start
    } else if (status === 'RUNNING') {
      if (isFuture(start)) {
        return res.status(400).json({ success: false, errors: { startDate: 'Running campaign cannot start in the future' } });
      }
      // end may be empty or today/future (planning finish)
    } else if (status === 'COMPLETED') {
      if (isFuture(start)) {
        return res.status(400).json({ success: false, errors: { startDate: 'Completed campaign cannot start in the future' } });
      }
      if (!end) {
        return res.status(400).json({ success: false, errors: { endDate: 'End Date required for COMPLETED' } });
      }
      if (isFuture(end)) {
        return res.status(400).json({ success: false, errors: { endDate: 'Completed campaign cannot end in the future' } });
      }
      if (end.getTime() < start.getTime()) {
        return res.status(400).json({ success: false, errors: { endDate: 'End Date cannot be before Start Date' } });
      }
    }
  }

  return next();
}

function pickCampaign(dto = {}) {
  return {
    _id: dto._id,
    name: dto.name,
    startDate: dto.startDate,
    endDate: dto.endDate,
    status: dto.status,
    totalRawIssued: dto.totalRawIssued,
    totalFiberProduced: dto.totalFiberProduced,
    meltReturns: dto.meltReturns,
    remarks: dto.remarks,
    createdBy: dto.createdBy,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
  };
}

// --- controllers -----------------------------------------------------------
export const createCampaign = async (req, res) => {
  try {
    const { name, startDate, endDate, status, remarks, totalRawIssued, totalFiberProduced, meltReturns } = req.body || {};

    const doc = new Campaign({
      companyId: companyIdFromRequest(req),
      name: String(name).trim(),
      startDate: normalizeCreateDate(startDate),
      endDate: endDate ? normalizeCreateDate(endDate) : undefined,
      status,
      remarks: remarks || '',
      totalRawIssued: Number(totalRawIssued) || 0,
      totalFiberProduced: Number(totalFiberProduced) || 0,
      meltReturns: Number(meltReturns) || 0,
      createdBy: req.user?.userId || req.user?.id || undefined,
    });

    const saved = await doc.save();
    return res.status(201).json({ success: true, data: pickCampaign(saved) });
  } catch (err) {
    return handleError(res, runningCampaignConflict(err), req);
  }
};

export const activeCampaigns = async (req, res) => {
  try {
    const rows = await Campaign.find({
      companyId: companyIdFromRequest(req),
      status: 'RUNNING',
    }).sort({ startDate: -1, createdAt: -1 }).lean();
    return res.status(200).json(rows);
  } catch (err) {
    return handleError(res, err, req);
  }
};

export const listCampaigns = async (req, res) => {
  try {
    const rows = await Campaign.find({ companyId: companyIdFromRequest(req) })
      .sort({ startDate: -1, createdAt: -1 }).lean();
    // console.log(rows);
    return res.status(200).json(rows);
  } catch (err) {
    return handleError(res, err, req);
  }
};

export const campaignHighlight = async (req, res) => {
  try {
    const companyId = companyIdFromRequest(req);
    if (!mongoose.isValidObjectId(companyId)) {
      throw new AppError('A valid company is required', { statusCode: 400, code: 'INVALID_COMPANY' });
    }
    const findByStatus = (status, sort) => Campaign.findOne({ companyId, status })
      .select('name status startDate endDate').sort(sort).lean();
    const recentStart = { startDate: -1, createdAt: -1, _id: -1 };
    const campaign = await findByStatus('RUNNING', recentStart)
      || await findByStatus('COMPLETED', { endDate: -1, ...recentStart })
      || await findByStatus('PLANNED', { createdAt: -1, _id: -1 });
    return res.status(200).json({ data: campaign || null });
  } catch (err) {
    return handleError(res, err, req);
  }
};

export const campaignOverview = async (req, res) => {
  try {
    const companyId = companyIdFromRequest(req);
    if (!mongoose.isValidObjectId(companyId)) {
      throw new AppError('A valid company is required', {
        statusCode: 400,
        code: 'INVALID_COMPANY',
      });
    }

    const [campaigns, productionStats] = await Promise.all([
      Campaign.find({ companyId })
        .sort({ status: 1, startDate: -1, createdAt: -1 })
        .lean(),
      ProductionBlanketRoll.aggregate([
        { $match: { companyId: new mongoose.Types.ObjectId(String(companyId)) } },
        { $set: { unitCount: { $ifNull: ['$moduleStripCount', 1] } } },
        {
          $group: {
            _id: '$campaign',
            totalUnits: { $sum: '$unitCount' },
            totalWeightKg: { $sum: '$weightKg' },
            acceptedUnits: { $sum: { $cond: ['$statusOk', '$unitCount', 0] } },
            acceptedWeightKg: { $sum: { $cond: ['$statusOk', '$weightKg', 0] } },
            rejectedUnits: { $sum: { $cond: ['$statusOk', 0, '$unitCount'] } },
            rejectedWeightKg: { $sum: { $cond: ['$statusOk', 0, '$weightKg'] } },
            lastProductionAt: { $max: '$at' },
          },
        },
      ]),
    ]);

    const statsByCampaign = new Map(productionStats.map(row => [String(row._id), row]));
    const rows = campaigns.map(campaign => {
      const stats = statsByCampaign.get(String(campaign._id)) || {};
      return {
        ...campaign,
        productionSummary: {
          totalUnits: Number(stats.totalUnits || 0),
          totalWeightKg: Number(Number(stats.totalWeightKg || 0).toFixed(3)),
          acceptedUnits: Number(stats.acceptedUnits || 0),
          acceptedWeightKg: Number(Number(stats.acceptedWeightKg || 0).toFixed(3)),
          rejectedUnits: Number(stats.rejectedUnits || 0),
          rejectedWeightKg: Number(Number(stats.rejectedWeightKg || 0).toFixed(3)),
          lastProductionAt: stats.lastProductionAt || null,
        },
      };
    });

    return res.status(200).json(rows);
  } catch (err) {
    return handleError(res, err, req);
  }
};

async function campaignReportContext(req) {
  const companyId = companyIdFromRequest(req);
  const { id } = req.params;
  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  const reportDate = String(req.query.date || '');
  const shift = String(req.query.shift || 'DAY').trim().toUpperCase();
  const quality = String(req.query.quality || 'ALL').trim().toUpperCase();

  if (!mongoose.isValidObjectId(companyId)) {
    throw new AppError('A valid company is required', {
      statusCode: 400,
      code: 'INVALID_COMPANY',
    });
  }
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid Campaign identifier', {
      statusCode: 400,
      code: 'INVALID_CAMPAIGN_ID',
    });
  }
  if (!datePattern.test(reportDate) || !DateTime.fromISO(reportDate).isValid) {
    throw new AppError('date must use YYYY-MM-DD format', {
      statusCode: 400,
      code: 'INVALID_REPORT_DATE',
    });
  }
  if (!['DAY', 'NIGHT'].includes(shift)) {
    throw new AppError('shift must be DAY or NIGHT', {
      statusCode: 400,
      code: 'INVALID_REPORT_SHIFT',
    });
  }
  if (!['ALL', 'OK', 'REJECTED'].includes(quality)) {
    throw new AppError('quality must be ALL, OK or REJECTED', {
      statusCode: 400,
      code: 'INVALID_REPORT_QUALITY',
    });
  }

  const campaign = await Campaign.findOne({ _id: id, companyId }).lean();
  if (!campaign) {
    throw new AppError('Campaign not found', {
      statusCode: 404,
      code: 'CAMPAIGN_NOT_FOUND',
    });
  }

  return {
    campaign,
    reportQuery: {
      campaignId: campaign._id,
      companyId,
      date: reportDate,
      shift,
      quality,
      familyId: req.query.familyId,
    },
  };
}

export const campaignProductionReport = async (req, res) => {
  try {
    const { campaign, reportQuery } = await campaignReportContext(req);
    const report = await getCampaignProductionReport(reportQuery);
    return res.status(200).json({ data: { campaign, ...report } });
  } catch (err) {
    return handleError(res, err, req);
  }
};

export const campaignProductionRecords = async (req, res) => {
  try {
    const { campaign, reportQuery } = await campaignReportContext(req);
    const report = await getCampaignProductionRecords({
      ...reportQuery,
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.status(200).json({
      data: {
        campaignId: campaign._id,
        range: report.range,
        appliedFilters: report.appliedFilters,
        records: report.records,
      },
      pagination: report.pagination,
    });
  } catch (err) {
    return handleError(res, err, req);
  }
};

export const getCampaignById = async (req, res) => {
  try {
    const { id } = req.params;
    const row = await Campaign.findOne({ _id: id, companyId: companyIdFromRequest(req) }).lean();
    // console.log("getCampaignById", row);
    if (!row) return res.status(404).json({ success: false, message: 'Campaign not found' });
    return res.status(200).json(row);
  } catch (err) {
    return handleError(res, err, req);
  }
};

export const updateCampaign = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, startDate, endDate, status, remarks, totalRawIssued, totalFiberProduced, meltReturns } = req.body || {};

    const patch = {
      name: String(name).trim(),
      startDate: normalizeDate(startDate),
      endDate: endDate ? normalizeDate(endDate) : undefined,
      status,
      remarks: remarks ?? '',
      totalRawIssued: Number(totalRawIssued) || 0,
      totalFiberProduced: Number(totalFiberProduced) || 0,
      meltReturns: Number(meltReturns) || 0,
    };

    const updated = await Campaign.findOneAndUpdate(
      { _id: id, companyId: companyIdFromRequest(req) },
      patch,
      { new: true },
    );
    if (!updated) return res.status(404).json({ success: false, message: 'Campaign not found' });
    return res.status(200).json({ success: true, data: pickCampaign(updated) });
  } catch (err) {
    return handleError(res, runningCampaignConflict(err), req);
  }
};

export const updateCampaignStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body || {};
    if (status !== 'RUNNING' && status !== 'COMPLETED') {
      throw new AppError('Select Running or Completed.', { statusCode: 400, code: 'INVALID_CAMPAIGN_STATUS' });
    }

    const companyId = companyIdFromRequest(req);
    if (!companyId) throw new AppError('Company context is required.', { statusCode: 403, code: 'COMPANY_REQUIRED' });
    const scope = { _id: id, companyId };
    const today = factoryToday();
    const starting = status === 'RUNNING';
    const beforeTomorrow = DateTime.fromJSDate(today, { zone: 'UTC' }).plus({ days: 1 }).toJSDate();
    const eligible = starting ? { status: 'PLANNED' } : { status: 'RUNNING', startDate: { $lt: beforeTomorrow } };
    const changes = starting ? {
      status,
      startDate: today,
      endDate: { $cond: [{ $gte: ['$endDate', today] }, '$endDate', '$$REMOVE'] },
    } : { status, endDate: today };
    const updated = await Campaign.findOneAndUpdate({ ...scope, ...eligible }, [{ $set: changes }], { new: true }).lean();
    if (updated) return res.status(200).json({ success: true, data: pickCampaign(updated) });

    const current = await Campaign.findOne(scope).lean();
    if (!current) throw new AppError('Campaign not found.', { statusCode: 404, code: 'CAMPAIGN_NOT_FOUND' });
    if (current.status === status) return res.status(200).json({ success: true, data: pickCampaign(current) });
    if (!starting && current.status === 'RUNNING' && current.startDate >= beforeTomorrow) {
      throw new AppError('The campaign start date is in the future.', { statusCode: 409, code: 'CAMPAIGN_START_DATE_IN_FUTURE' });
    }
    if (current.status === eligible.status) {
      throw new AppError('Campaign status changed. Refresh and try again.', { statusCode: 409, code: 'CAMPAIGN_STATUS_CONFLICT' });
    }
    throw new AppError(starting ? 'Only a planned campaign can be started.' : 'Only a running campaign can be completed.', {
      statusCode: 409, code: 'CAMPAIGN_STATUS_CONFLICT',
    });
  } catch (err) {
    return handleError(res, runningCampaignConflict(err), req);
  }
};

export const deleteCampaign = async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = companyIdFromRequest(req);
    const campaign = await Campaign.findOne({
      _id: id,
      companyId,
    }).select('_id name status operationsPlan.revision').lean();
    if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found' });
    if (campaign.status === 'RUNNING') {
      throw new AppError(
        'A running Campaign cannot be deleted. Complete it before starting another Campaign.',
        { statusCode: 409, code: 'RUNNING_CAMPAIGN_DELETE_FORBIDDEN' },
      );
    }
    const [productionRecords, ingestBatches, inventoryLots, inventorySerials, operationEntries] = await Promise.all([
      ProductionBlanketRoll.countDocuments({ companyId, campaign: campaign._id }),
      GatewayIngestBatch.countDocuments({ companyId, campaign: campaign._id }),
      InventoryLot.countDocuments({ companyId, campaignId: campaign._id }),
      InventorySerial.countDocuments({ companyId, campaignId: campaign._id }),
      CampaignOperationEntry.countDocuments({ companyId, campaignId: campaign._id }),
    ]);
    const references = {
      productionRecords, ingestBatches, inventoryLots, inventorySerials, operationEntries,
      planRevisions: campaign.operationsPlan?.revision ?? 0,
    };
    if (Object.values(references).some(Boolean)) {
      throw new AppError(
        'This Campaign has manufacturing or inventory history and cannot be deleted. Keep it as Completed for traceability.',
        { statusCode: 409, code: 'CAMPAIGN_IN_USE', details: references },
      );
    }
    const removed = await Campaign.deleteOne({
      _id: campaign._id,
      companyId,
      status: { $ne: 'RUNNING' },
      $or: [{ 'operationsPlan.revision': 0 }, { 'operationsPlan.revision': { $exists: false } }],
    });
    if (!removed.deletedCount) {
      throw new AppError('The Campaign changed. Refresh before deleting it.', {
        statusCode: 409, code: 'STALE_CAMPAIGN',
      });
    }
    return res.status(200).json({ success: true, message: 'Campaign deleted' });
  } catch (err) {
    return handleError(res, err, req);
  }
};
