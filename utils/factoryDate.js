import { DateTime } from 'luxon';
import { AppError } from './errorHandler.js';

export const FACTORY_TIME_ZONE = 'Asia/Kolkata';

const invalidDate = message => new AppError(message, { statusCode: 400, code: 'INVALID_FACTORY_DATE' });

export function factoryDay(value, label = 'Date') {
  const day = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? DateTime.fromISO(value, { zone: FACTORY_TIME_ZONE })
    : null;
  if (!day?.isValid || day.year < 1) throw invalidDate(`Enter a valid ${label.toLowerCase()} (IST)`);
  return day;
}

export function factoryOccurrence({ date, time }, label) {
  const day = factoryDay(date, `${label} date`);
  if (time != null && time !== '' && (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) {
    throw invalidDate(`Enter a valid ${label.toLowerCase()} time (IST)`);
  }
  const localTime = time || null;
  const at = localTime ? DateTime.fromISO(`${date}T${localTime}`, { zone: FACTORY_TIME_ZONE }) : day;
  if (at.toMillis() > Date.now()) {
    throw invalidDate(`${label} ${localTime ? 'date and time' : 'date'} cannot be in the future`);
  }
  return { date: day.toISODate(), time: localTime, at: at.toJSDate() };
}

export function factoryOccurrenceFromDate(at) {
  const local = DateTime.fromJSDate(at, { zone: FACTORY_TIME_ZONE });
  return { date: local.toISODate(), time: local.toFormat('HH:mm') };
}
