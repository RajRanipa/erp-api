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
import { expressErrorHandler } from '../utils/errorHandler.js';

const id = () => new mongoose.Types.ObjectId();

test('electricity readings isolate tenants and recalculate a missing-slot interval after backfill', {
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
    const period = '?from=2026-10-02&to=2026-10-02';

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
      date: '2026-10-01', slot: 'AM', readAt: '2026-10-01T08:05:00+05:30',
      kwh: '1128516', kvarh: '197063', kvah: '1147212', pf: '-999', md: '3746.2',
    };
    const closing = {
      date: '2026-10-02', slot: 'AM', readAt: '2026-10-02T08:20:00+05:30',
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
    const withGap = await request(viewer, null, period);
    assert.equal(withGap.status, 200);
    assert.equal(withGap.body.data.length, 1);
    assert.deepEqual(withGap.body.data[0].usage, {
      kwh: 1894, kvarh: 349, kvah: 1926, previousDate: '2026-10-01', previousSlot: 'AM',
      previousReadAt: new Date(opening.readAt).toISOString(), spansMissingSlots: true,
    });
    assert.equal((await request(otherOperator, null, period)).body.data[0].kwh, 9);

    const evening = {
      ...opening, slot: 'PM', readAt: '2026-10-01T20:15:00+05:30', kwh: '1129410',
    };
    assert.equal((await request(operator, evening)).status, 201);
    const corrected = (await request(viewer, null, period)).body.data[0].usage;
    assert.equal(corrected.kwh, 1000);
    assert.equal(corrected.previousSlot, 'PM');
    assert.equal(corrected.spansMissingSlots, false);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (oldSecret === undefined) delete process.env.JWT_ACCESS_SECRET;
    else process.env.JWT_ACCESS_SECRET = oldSecret;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
