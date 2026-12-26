import { DateTime } from 'luxon';
import mongoose from 'mongoose';
import ElectricityReading from '../models/ElectricityReading.js';
import { AppError } from '../utils/errorHandler.js';
import { FACTORY_TIME_ZONE, factoryDay } from '../utils/factoryDate.js';

const mainMeter = companyId => ({ companyId, meterCode: { $in: ['PGVCL_MAIN', null] } });
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const timestampWithZone = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

const invalid = (message, field) => new AppError(message, {
  statusCode: 400,
  code: 'INVALID_ELECTRICITY_READING',
  details: { field },
});

function requireCompany(companyId) {
  if (!mongoose.isObjectIdOrHexString(companyId)) {
    throw new AppError('Select a company to use electricity readings', {
      statusCode: 401,
      code: 'COMPANY_REQUIRED',
    });
  }
}

function meterValue(value, field, label, { optional = false, signed = false } = {}) {
  if (optional && (value == null || (typeof value === 'string' && value.trim() === ''))) return null;
  const number = typeof value === 'number' ? value
    : typeof value === 'string' && decimal.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isFinite(number) || Math.abs(number) > Number.MAX_SAFE_INTEGER || (!signed && number < 0)) {
    throw invalid(`Enter a valid ${label} reading`, field);
  }
  return number;
}

export function parseElectricityReading(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('Enter the electricity meter reading', 'reading');
  }
  const date = factoryDay(input.date, 'Reading date').toISODate();
  const time = typeof input.readAt === 'string' && timestampWithZone.test(input.readAt)
    ? DateTime.fromISO(input.readAt, { zone: FACTORY_TIME_ZONE, setZone: false })
    : null;
  if (!time?.isValid || time.toISODate() !== date) {
    throw invalid('Reading time must be on the selected date in IST', 'readAt');
  }
  if (time.toMillis() > Date.now()) throw invalid('Reading time cannot be in the future', 'readAt');
  const slot = time.hour < 12 ? 'AM' : 'PM';
  if (input.slot !== undefined && input.slot !== slot) {
    throw invalid('Reading time must match the selected AM or PM slot', 'readAt');
  }

  return {
    date,
    slot,
    readAt: time.toJSDate(),
    kwh: meterValue(input.kwh, 'kwh', 'kWh'),
    kvarh: meterValue(input.kvarh, 'kvarh', 'kVArh'),
    kvah: meterValue(input.kvah, 'kvah', 'kVAh'),
    pf: meterValue(input.pf, 'pf', 'power factor', { optional: true, signed: true }),
    md: meterValue(input.md, 'md', 'maximum demand', { optional: true }),
  };
}

const registerDifference = (current, previous) => current < previous
  ? null
  : Number((current - previous).toFixed(6));

export function electricityUsage(reading, previous) {
  if (!previous) return null;
  const spansMissingDays = reading.date > factoryDay(previous.date).plus({ days: 1 }).toISODate();
  return {
    kwh: registerDifference(reading.kwh, previous.kwh),
    kvarh: registerDifference(reading.kvarh, previous.kvarh),
    kvah: registerDifference(reading.kvah, previous.kvah),
    previousReadAt: previous.readAt,
    previousDate: previous.date,
    previousSlot: previous.slot,
    spansMissingDays,
    spansMissingSlots: spansMissingDays,
  };
}

const previousReading = (companyId, at) => ElectricityReading.findOne({
  ...mainMeter(companyId), readAt: { $lt: at },
}).sort({ readAt: -1 }).lean();

async function readingHistory(companyId, query) {
  const limit = Number(query.limit ?? 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw invalid('Choose a history limit between 1 and 100 readings', 'limit');
  }
  const filter = mainMeter(companyId);
  if (query.before !== undefined) {
    const before = typeof query.before === 'string' && timestampWithZone.test(query.before)
      ? DateTime.fromISO(query.before) : null;
    if (!before?.isValid) throw invalid('Choose a valid history cursor', 'before');
    filter.readAt = { $lt: before.toJSDate() };
  }
  // The extra older reading supplies the usage for the last reading on this page.
  const readings = await ElectricityReading.find(filter).sort({ readAt: -1 }).limit(limit + 1).lean();
  return readings.slice(0, limit).map((reading, index) => ({
    ...reading, usage: electricityUsage(reading, readings[index + 1]),
  }));
}

export async function listElectricityReadings(companyId, query = {}) {
  requireCompany(companyId);
  if (query.limit !== undefined || query.before !== undefined) {
    if (query.from !== undefined || query.to !== undefined) {
      throw invalid('Choose either a date range or a history page', 'from');
    }
    return readingHistory(companyId, query);
  }
  const end = query.to === undefined ? DateTime.now().setZone(FACTORY_TIME_ZONE)
    : factoryDay(query.to, 'End date');
  const start = query.from === undefined ? end.minus({ days: 30 })
    : factoryDay(query.from, 'Start date');
  const from = start.toISODate();
  const to = end.toISODate();
  if (from > to) throw invalid('Start date must be on or before end date', 'from');

  const [readings, prior] = await Promise.all([
    ElectricityReading.find({ ...mainMeter(companyId), date: { $gte: from, $lte: to } }).sort({ readAt: 1 }).lean(),
    previousReading(companyId, start.startOf('day').toJSDate()),
  ]);

  // Backdating a reading changes its own interval and the following reading's interval.
  return readings.map((reading, index) => ({
    ...reading,
    usage: electricityUsage(reading, index === 0 ? prior : readings[index - 1]),
  }));
}

export async function recordElectricityReading(companyId, by, input) {
  requireCompany(companyId);
  if (!mongoose.isObjectIdOrHexString(by)) {
    throw new AppError('A signed-in operator is required', { statusCode: 401, code: 'AUTH_REQUIRED' });
  }
  const entry = parseElectricityReading(input);
  const day = { ...mainMeter(companyId), date: entry.date };
  // A pre-daily AM or PM row also occupies the date. The partial unique index
  // arbitrates simultaneous new daily submissions, including AM versus PM.
  let existing = await ElectricityReading.find(day).lean();
  let reading;
  const identical = row => row.readAt.getTime() === entry.readAt.getTime()
    && ['kwh', 'kvarh', 'kvah', 'pf', 'md'].every(field => (row[field] ?? null) === entry[field]);
  if (!existing.length) {
    try {
      const document = await ElectricityReading.create({ ...entry, daily: true, companyId, by });
      reading = document.toObject();
    } catch (error) {
      if (error.code !== 11000) throw error;
      existing = await ElectricityReading.find(day).lean();
      if (!existing.length) throw error;
    }
  }
  const created = !!reading;
  reading ??= existing.find(identical);
  if (!reading) {
    throw new AppError('A main-meter reading is already recorded for this date (IST)', {
      statusCode: 409,
      code: 'ELECTRICITY_READING_EXISTS',
    });
  }
  const prior = await previousReading(companyId, reading.readAt);
  return { reading: { ...reading, usage: electricityUsage(reading, prior) }, created };
}
