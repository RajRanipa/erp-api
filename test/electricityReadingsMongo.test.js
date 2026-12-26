import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import ElectricityReading from '../models/ElectricityReading.js';
import Membership from '../models/Membership.js';
import Role from '../models/Role.js';
import User from '../models/User.js';
import electricityRoutes from '../routes/electricityRoutes.js';
import { parseElectricityReading } from '../services/electricityReadingService.js';
import { expressErrorHandler } from '../utils/errorHandler.js';

const id = () => new mongoose.Types.ObjectId();

test('main meter enforces one reading per IST date and returns metered usage throughout its history', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1',
  timeout: 20000,
}, async () => {
  // Use a fresh database on the repository's fixed loopback test replica set.
  await mongoose.connect(`mongodb://127.0.0.1:28149/orient_electricity_${id()}?replicaSet=orient_dispatch_test`, {
    serverSelectionTimeoutMS: 5000,
  });
  let server;
  const oldSecret = process.env.JWT_ACCESS_SECRET;
  process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
  try {
    await ElectricityReading.init();

    async function memberToken(companyId, permissions) {
      const userId = id();
      await User.collection.insertOne({
        _id: userId, companyId, email: `${userId}@example.test`, fullName: 'Test operator',
        status: 'active', isVerified: true, tokenVersion: 0,
      });
      const role = await Role.create({ companyId, key: `operator_${userId}`, name: 'Operator', permissions });
      await Membership.create({ userId, companyId, roleId: role._id });
      return jwt.sign({ userId: String(userId), companyId: String(companyId) }, process.env.JWT_ACCESS_SECRET);
    }

    const companyId = id();
    const operator = await memberToken(companyId, ['electricity:read', 'electricity:create']);
    const viewer = await memberToken(companyId, ['electricity:read']);
    const otherOperator = await memberToken(id(), ['electricity:read', 'electricity:create']);

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/electricity', electricityRoutes);
    app.use(expressErrorHandler);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api/electricity/readings`;
    const period = '?from=2024-10-02&to=2024-10-02';

    async function request(token, body, query = '') {
      const response = await fetch(`${url}${query}`, {
        method: body ? 'POST' : 'GET',
        headers: {
          ...(token ? { cookie: `accessToken=${token}` } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: await response.json() };
    }

    const opening = {
      date: '2024-10-01', readAt: '2024-10-01T09:00:00+05:30',
      kwh: '1128516', kvarh: '197063', kvah: '1147212', pf: '-999', md: '3746.2',
    };
    const closing = {
      date: '2024-10-02', readAt: '2024-10-02T08:55:00+05:30',
      kwh: '1130410', kvarh: '197412', kvah: '1149138',
    };

    assert.equal((await request(null, null, period)).status, 401);
    assert.equal((await request(viewer, opening)).status, 403);
    const opened = await request(operator, opening);
    assert.equal(opened.status, 201);
    assert.equal(opened.body.data.pf, -999);
    assert.equal(opened.body.data.md, 3746.2);
    assert.equal(opened.body.data.usage, null);
    assert.equal((await request(operator, opening)).status, 200);
    assert.equal((await request(operator, { ...opening, kwh: '1128517' })).status, 409);

    assert.equal((await request(otherOperator, { ...closing, kwh: '9' })).status, 201);
    assert.equal((await request(operator, closing)).status, 201);
    const day = await request(viewer, null, period);
    assert.equal(day.status, 200);
    assert.equal(day.body.data.length, 1);
    assert.deepEqual(day.body.data[0].usage, {
      kwh: 1894, kvarh: 349, kvah: 1926, previousDate: opening.date, previousSlot: 'AM',
      previousReadAt: new Date(opening.readAt).toISOString(), spansMissingDays: false, spansMissingSlots: false,
    });
    assert.equal((await request(otherOperator, null, period)).body.data[0].kwh, 9);

    const evening = { ...opening, slot: 'PM', readAt: '2024-10-01T20:15:00+05:30' };
    assert.equal((await request(operator, evening)).status, 409);

    const fifth = { ...closing, date: '2024-10-05', readAt: '2024-10-05T07:00:00+05:30', kwh: 1133010 };
    const competing = await Promise.all([
      request(operator, fifth),
      request(operator, { ...fifth, slot: 'PM', readAt: '2024-10-05T20:00:00+05:30' }),
    ]);
    assert.deepEqual(competing.map(r => r.status).sort(), [201, 409]);
    assert.equal(await ElectricityReading.countDocuments({ companyId, date: fifth.date }), 1);
    assert.equal(competing.find(r => r.status === 201).body.data.usage.spansMissingDays, true);

    const backfill = { ...closing, date: '2024-10-04', readAt: '2024-10-04T09:15:00+05:30', kwh: 1131410 };
    const retries = await Promise.all([request(operator, backfill), request(operator, backfill)]);
    assert.deepEqual(retries.map(r => r.status).sort(), [200, 201]);
    const page = (await request(viewer, null, '?limit=2')).body.data;
    assert.deepEqual(page.map(row => row.date), [fifth.date, backfill.date]);
    assert.equal(page[0].usage.kwh, 1600);
    assert.equal(page[0].usage.spansMissingDays, false);
    assert.equal(page[1].usage.kwh, 1000);
    assert.equal(page[1].usage.spansMissingDays, true);
    assert.equal(page[1].usage.previousDate, closing.date);

    // Both half-day readings from the old schedule remain individually accessible.
    const oldAM = { ...opening, date: '2024-07-05', slot: 'AM', readAt: '2024-07-05T07:30:00+05:30', kwh: 32 };
    const oldPM = { ...oldAM, slot: 'PM', readAt: '2024-07-05T19:30:00+05:30', kwh: 50 };
    await ElectricityReading.create([oldAM, oldPM].map(input => ({
      ...parseElectricityReading(input), companyId, by: opened.body.data.by,
    })));
    const oldPMRetry = await request(operator, oldPM);
    assert.equal(oldPMRetry.status, 200);
    assert.equal(oldPMRetry.body.data.usage.kwh, 18);
    assert.equal((await request(operator, { ...oldAM, kwh: 33 })).status, 409);

    const oldDates = (await request(viewer, null, '?limit=2&before=' + page[1].readAt)).body.data;
    assert.deepEqual(oldDates.map(row => row.date), [closing.date, opening.date]);
    assert.equal(oldDates[1].usage.previousReadAt, new Date(oldPM.readAt).toISOString());
    const legacyPage = (await request(viewer, null, '?limit=1&before=' + oldDates[1].readAt)).body.data;
    assert.equal(legacyPage[0].slot, 'PM');
    assert.equal(legacyPage[0].usage.kwh, 18);
    const earliest = (await request(viewer, null, '?limit=1&before=' + legacyPage[0].readAt)).body.data;
    assert.equal(earliest[0].slot, 'AM');
    assert.equal(earliest[0].usage, null);
    assert.deepEqual((await request(viewer, null, '?limit=1&before=' + earliest[0].readAt)).body.data, []);
    assert.deepEqual((await request(otherOperator, null, '?limit=20')).body.data.map(row => row.kwh), [9]);
    assert.equal((await request(viewer, null, '?limit=101')).status, 400);
    assert.equal((await request(viewer, null, '?before=invalid')).status, 400);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (oldSecret === undefined) delete process.env.JWT_ACCESS_SECRET;
    else process.env.JWT_ACCESS_SECRET = oldSecret;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
