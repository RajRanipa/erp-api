import { DateTime } from 'luxon';
import mongoose from 'mongoose';
import ElectricityReading from '../models/ElectricityReading.js';
import { AppError } from '../utils/errorHandler.js';
import { FACTORY_TIME_ZONE, factoryDay } from '../utils/factoryDate.js';

const chronological = { date: 1, slot: 1 };
const preceding = { date: -1, slot: -1 };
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
  if (input.slot !== 'AM' && input.slot !== 'PM') throw invalid('Choose AM or PM', 'slot');

  const time = typeof input.readAt === 'string' && timestampWithZone.test(input.readAt)
    ? DateTime.fromISO(input.readAt, { zone: FACTORY_TIME_ZONE, setZone: false })
    : null;
  if (!time?.isValid || time.toISODate() !== date) {
    throw invalid('Reading time must be on the selected date in IST', 'readAt');
  }
  if (time.toMillis() > Date.now()) throw invalid('Reading time cannot be in the future', 'readAt');
  if ((time.hour < 12 ? 'AM' : 'PM') !== input.slot) {
    throw invalid('Reading time must match the selected AM or PM slot', 'readAt');
  }

  return {
    date,
    slot: input.slot,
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
  const nextSlot = previous.slot === 'AM' ? 'PM' : 'AM';
  const nextDate = previous.slot === 'AM' ? previous.date
    : factoryDay(previous.date).plus({ days: 1 }).toISODate();
  return {
    kwh: registerDifference(reading.kwh, previous.kwh),
    kvarh: registerDifference(reading.kvarh, previous.kvarh),
    kvah: registerDifference(reading.kvah, previous.kvah),
    previousReadAt: previous.readAt,
    previousDate: previous.date,
    previousSlot: previous.slot,
    spansMissingSlots: reading.date !== nextDate || reading.slot !== nextSlot,
  };
}

const previousReading = (companyId, { date, slot }) => ElectricityReading.findOne({
  companyId,
  $or: [{ date: { $lt: date } }, { date, slot: { $lt: slot } }],
}).sort(preceding).lean();

export async function listElectricityReadings(companyId, query = {}) {
  requireCompany(companyId);
  const end = query.to === undefined ? DateTime.now().setZone(FACTORY_TIME_ZONE)
    : factoryDay(query.to, 'End date');
  const start = query.from === undefined ? end.minus({ days: 30 })
    : factoryDay(query.from, 'Start date');
  const from = start.toISODate();
  const to = end.toISODate();
  if (from > to) throw invalid('Start date must be on or before end date', 'from');

  const [readings, prior] = await Promise.all([
    ElectricityReading.find({ companyId, date: { $gte: from, $lte: to } }).sort(chronological).lean(),
    previousReading(companyId, { date: from, slot: 'AM' }),
  ]);

  // Derive usage from neighboring readings so entering a missed slot updates both intervals.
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
  let reading;
  let created = true;

  try {
    const document = await ElectricityReading.create({ ...entry, companyId, by });
    reading = document.toObject();
  } catch (error) {
    if (error.code !== 11000) throw error;
    reading = await ElectricityReading.findOne({ companyId, date: entry.date, slot: entry.slot }).lean();
    const identical = reading && reading.readAt.getTime() === entry.readAt.getTime()
      && ['kwh', 'kvarh', 'kvah', 'pf', 'md'].every(field => reading[field] === entry[field]);
    if (!identical) {
      throw new AppError('This date and slot already have an electricity reading', {
        statusCode: 409,
        code: 'ELECTRICITY_READING_EXISTS',
      });
    }
    created = false;
  }

  const prior = await previousReading(companyId, reading);
  return { reading: { ...reading, usage: electricityUsage(reading, prior) }, created };
}
