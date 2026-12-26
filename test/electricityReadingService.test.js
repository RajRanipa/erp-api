import assert from 'node:assert/strict';
import test from 'node:test';
import { electricityUsage, parseElectricityReading } from '../services/electricityReadingService.js';

const octoberFirst = {
  date: '2024-10-01',
  slot: 'AM',
  readAt: '2024-10-01T08:10:00+05:30',
  kwh: '1128516',
  kvarh: '197063',
  kvah: '1147212',
  pf: '-999',
  md: '3746.2',
};

test('daily electricity readings derive the time of day and accept matching legacy slots', () => {
  const entry = parseElectricityReading(octoberFirst);
  assert.deepEqual(entry, {
    date: '2024-10-01', slot: 'AM', readAt: new Date('2024-10-01T02:40:00Z'),
    kwh: 1128516, kvarh: 197063, kvah: 1147212, pf: -999, md: 3746.2,
  });
  assert.equal(parseElectricityReading({ ...octoberFirst, readAt: '2024-09-30T19:00:00Z' }).slot, 'AM');
  assert.equal(parseElectricityReading({ ...octoberFirst, slot: undefined, readAt: '2024-10-01T09:00:00Z' }).slot, 'PM');
  assert.throws(() => parseElectricityReading({ ...octoberFirst, slot: 'PM' }), /AM or PM slot/);
  assert.throws(() => parseElectricityReading({ ...octoberFirst, readAt: '2024-09-30T02:40:00Z' }), /selected date in IST/);
  assert.throws(() => parseElectricityReading({ ...octoberFirst, readAt: '2024-10-01T08:10:00' }), /selected date in IST/);
});

test('electricity input keeps zero readings and treats missing PF or MD as unknown', () => {
  const entry = parseElectricityReading({ ...octoberFirst, kwh: 0, pf: ' ', md: null });
  assert.equal(entry.kwh, 0);
  assert.equal(entry.pf, null);
  assert.equal(entry.md, null);
  for (const kwh of [null, '', '0x10', '-1', false, { value: 5 }, Infinity]) {
    assert.throws(() => parseElectricityReading({ ...octoberFirst, kwh }), /valid kWh reading/);
  }
});

test('usage preserves legacy same-day intervals and flags skipped calendar days', () => {
  const am = parseElectricityReading(octoberFirst);
  const pm = parseElectricityReading({
    ...octoberFirst, slot: 'PM', readAt: '2024-10-01T20:10:00+05:30',
    kwh: '1130410', kvarh: '197062.5', kvah: '1147212',
  });
  assert.equal(electricityUsage(am, null), null);
  assert.deepEqual(electricityUsage(pm, am), {
    kwh: 1894, kvarh: null, kvah: 0,
    previousReadAt: am.readAt, previousDate: '2024-10-01', previousSlot: 'AM', spansMissingDays: false, spansMissingSlots: false,
  });
  const tomorrow = parseElectricityReading({
    ...octoberFirst, date: '2024-10-02', readAt: '2024-10-02T08:10:00+05:30',
    kwh: '1130410.125', kvarh: '197412', kvah: '1149138',
  });
  assert.equal(electricityUsage(tomorrow, pm).spansMissingSlots, false);
  assert.equal(electricityUsage(tomorrow, pm).kwh, 0.125);
  assert.equal(electricityUsage(tomorrow, am).spansMissingDays, false);
  assert.equal(electricityUsage(tomorrow, am).kvah, 1926);
  assert.equal(electricityUsage({ ...tomorrow, date: '2024-10-03' }, am).spansMissingDays, true);
});
