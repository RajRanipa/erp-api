import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { DateTime } from 'luxon';
import mongoose from 'mongoose';
import SalesSubmission from '../models/SalesSubmission.js';
import SalesVoucher, { SalesBook } from '../models/SalesVoucher.js';
import { calculateSale, salesJournal } from '../services/salesAccounting.js';
import { governmentStatus, submitGovernment } from '../services/salesGovernment.js';
import { nicStatus, submitNic } from '../services/nicEinvoice.js';

const publicKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' });
const gstin = '24ABCDE1234F1Z5';
const payload = { SellerDtls: { Gstin: gstin }, DocDtls: { No: 'TEST/1' } };
const irn = 'a'.repeat(64);
const registration = {
  Irn: irn, AckNo: 123456789012345, AckDt: '2025-04-02 12:30:00', SignedQRCode: 'test.QR.value',
  SignedInvoice: 'test.signed.value', Status: 'ACT',
};
const waybill = { EwbNo: 12345678901234, EwbDt: '2025-04-02 12:30:00', EwbValidTill: '2025-04-03 23:59:00' };
const response = body => ({ ok: true, json: async () => body });
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');

function encrypt(clear, key) {
  const cipher = crypto.createCipheriv('aes-256-ecb', key, null);
  return Buffer.concat([cipher.update(clear), cipher.final()]).toString('base64');
}

function fixture(t, environment = 'sandbox') {
  const company = crypto.randomBytes(12).toString('hex');
  const prefix = 'NIC_' + environment.toUpperCase() + '_';
  const host = environment === 'sandbox' ? 'https://einv-apisandbox.nic.in' : 'https://api.einvoice1.gst.gov.in';
  const opts = {
    COMPANY_ID: company, GSTIN: gstin, CLIENT_ID: 'testclient', CLIENT_SECRET: 'clientsecret', USERNAME: 'testuser',
    PASSWORD: 'secretpassword', PUBLIC_KEY: publicKey.replaceAll('\n', '\\n'),
    AUTH_URL: host + '/v1.04/auth', IRN_URL: host + '/api/Invoice', EWB_URL: host + '/api/einvewb/ewaybill',
  };
  const previous = { ...process.env };
  process.env.NIC_EINVOICE_ENV = environment;
  for (const [key, value] of Object.entries(opts)) process.env[prefix + key] = value;
  t.after(() => {
    for (const key of ['NIC_EINVOICE_ENV', ...Object.keys(opts).map(name => prefix + name)]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });

  // Intercept only the local test auth plaintext to serve the mock response.
  // The client still encrypts the actual request with a disposable RSA key.
  const auth = [];
  const original = crypto.publicEncrypt;
  t.mock.method(crypto, 'publicEncrypt', (options, input) => {
    auth.push(JSON.parse(Buffer.from(input.toString(), 'base64').toString()));
    return original(options, input);
  });
  const calls = [];
  const documents = [];
  const key = crypto.randomBytes(32);
  const api = { company, calls, documents, auth, opts, prefix };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, ...options });
    if (url === opts.AUTH_URL) {
      if (api.rejectAuth) return response({ Status: 0, ErrorDetails: 'secretpassword' });
      return response({ Status: 1, Data: {
        ClientId: opts.CLIENT_ID, UserName: opts.USERNAME, AuthToken: 'testtoken',
        Sek: encrypt(key, Buffer.from(auth.at(-1).AppKey, 'base64')),
        TokenExpiry: DateTime.now().setZone('Asia/Kolkata').plus({ minutes: 30 }).toFormat('yyyy-MM-dd HH:mm:ss'),
      } });
    }
    const decipher = crypto.createDecipheriv('aes-256-ecb', key, null);
    const data = decipher.update(JSON.parse(options.body).Data, 'base64');
    documents.push(JSON.parse(Buffer.concat([data, decipher.final()]).toString()));
    if (api.generation) return api.generation();
    const result = url === opts.IRN_URL ? registration : waybill;
    return response({ Status: '1', Data: encrypt(JSON.stringify(result), key) });
  });
  return api;
}

test('NIC requires company, GSTIN, environment-specific credentials and approved HTTPS endpoints', async t => {
  const { company, prefix, calls } = fixture(t);
  assert.deepEqual(nicStatus(gstin, company), { configured: true, environment: 'sandbox' });
  assert.equal(nicStatus(gstin, '010101010101010101010101').configured, false);
  assert.equal(nicStatus('27ABCDE1234F1Z5', company).configured, false);
  await assert.rejects(submitNic(gstin, 'IRN', {}, company), { code: 'NIC_INVALID_REQUEST' });
  await assert.rejects(submitNic(gstin, 'EWB', { Irn: 'missing' }, company), { code: 'NIC_INVALID_REQUEST' });
  await assert.rejects(submitNic(gstin, 'DELETE', payload, company), { code: 'NIC_INVALID_REQUEST' });
  for (const value of [
    'http://einv-apisandbox.nic.in/api/Invoice', 'https://einv-apisandbox.nic.in.example.org/api/Invoice',
    'https://api.einvoice1.gst.gov.in/api/Invoice', 'https://einv-apisandbox.nic.in/api/Invoice?redirect=1',
    'https://user:password@einv-apisandbox.nic.in/api/Invoice', 'https://einv-apisandbox.nic.in:5000/api/Invoice',
  ]) {
    process.env[prefix + 'IRN_URL'] = value;
    assert.equal(nicStatus(gstin, company).configured, false);
    await assert.rejects(submitNic(gstin, 'IRN', payload, company), { code: 'NIC_NOT_CONFIGURED' });
  }
  delete process.env.NIC_EINVOICE_ENV;
  assert.deepEqual(nicStatus(gstin, company), { configured: false, environment: 'disabled' });
  assert.equal(calls.length, 0);
});

test('mock NIC sandbox exchanges one encrypted authentication, invoice and way bill by IRN', async t => {
  const { company, calls, documents, auth, opts } = fixture(t);
  const transport = { Irn: irn, Distance: 150 };
  assert.deepEqual(await submitNic(gstin, 'IRN', payload, company), registration);
  assert.deepEqual(await submitNic(gstin, 'EWB', transport, company), waybill);
  assert.deepEqual(documents, [payload, transport]);
  assert.equal(auth.length, 1);
  assert.equal(auth[0].UserName, opts.USERNAME);
  assert.equal(auth[0].Password, opts.PASSWORD);
  assert.equal(Buffer.from(auth[0].AppKey, 'base64').length, 32);
  assert.deepEqual(calls.map(call => call.url), [opts.AUTH_URL, opts.IRN_URL, opts.EWB_URL]);
  for (const call of calls) {
    assert.equal(call.redirect, 'error');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers.client_id, opts.CLIENT_ID);
    assert.equal(call.headers.client_secret, opts.CLIENT_SECRET);
    assert.equal(call.headers.Gstin, opts.GSTIN);
    assert.doesNotMatch(call.body, /secretpassword|SellerDtls|AppKey|TEST\/1/);
  }
  assert.equal(calls[0].headers.AuthToken, undefined);
  assert.equal(calls[1].headers.AuthToken, 'testtoken');
  assert.equal(calls[2].headers.user_name, opts.USERNAME);
});

test('mock production credentials never use sandbox and rejected auth sends no invoice', async t => {
  const api = fixture(t, 'production');
  api.rejectAuth = true;
  assert.deepEqual(nicStatus(gstin, api.company), { configured: true, environment: 'production' });
  await assert.rejects(submitNic(gstin, 'IRN', payload, api.company), error => {
    assert.doesNotMatch(error.message, /secretpassword/);
    return error.code === 'NIC_AUTH_FAILED';
  });
  assert.deepEqual(api.calls.map(call => call.url), [api.opts.AUTH_URL]);
});

test('concurrent requests for different invoices share NIC authentication and invalid tokens are dropped', async t => {
  const api = fixture(t);
  await Promise.all(['A', 'B'].map(No => submitNic(gstin, 'IRN', { ...payload, DocDtls: { No } }, api.company)));
  assert.equal(api.auth.length, 1);
  api.generation = () => response({ Status: 0, ErrorDetails: [{ ErrorCode: 1005 }] });
  await assert.rejects(submitNic(gstin, 'IRN', payload, api.company), { code: 'NIC_REJECTED' });
  assert.equal(api.calls.length, 4);
  delete api.generation;
  await submitNic(gstin, 'IRN', payload, api.company);
  assert.equal(api.auth.length, 2);
  assert.notEqual(api.auth[0].AppKey, api.auth[1].AppKey);
});

test('mock NIC distinguishes validation failures from duplicate and unknown outcomes without resubmitting', async t => {
  const api = fixture(t);
  const rejected = code => response({
    status: '0', ErrorDetails: encode([{ ErrorCode: code, ErrorMessage: 'sensitive upstream details' }]),
  });
  api.generation = () => rejected('2176');
  await assert.rejects(submitNic(gstin, 'IRN', payload, api.company), error => {
    assert.match(error.message, /2176/);
    assert.doesNotMatch(error.message, /sensitive/);
    return error.code === 'NIC_REJECTED';
  });
  for (const failure of [
    () => rejected(2150), () => rejected(2295), () => rejected(4002), () => rejected(4026), () => rejected(5001),
    () => ({ ok: false }), () => response({ Status: 1, Data: 'broken' }), () => { throw new Error('secretpassword'); },
  ]) {
    api.generation = failure;
    const before = api.calls.length;
    await assert.rejects(submitNic(gstin, 'IRN', payload, api.company), error => {
      assert.doesNotMatch(error.message, /secretpassword|sensitive/);
      return error.code === 'NIC_OUTCOME_UNKNOWN';
    });
    assert.equal(api.calls.length, before + 1);
  }
});

test('posted invoice makes a single NIC submission across concurrent requests and blocks uncertain retries', {
  skip: process.env.DISPATCH_LOCAL_MONGO_TEST !== '1', timeout: 30000,
}, async t => {
  const api = fixture(t);
  const id = () => new mongoose.Types.ObjectId();
  await mongoose.connect('mongodb://127.0.0.1:28149/orient_nic_test_' + id() + '?replicaSet=orient_dispatch_test', {
    serverSelectionTimeoutMS: 5000,
  });
  try {
    await Promise.all([SalesVoucher.init(), SalesBook.init(), SalesSubmission.init()]);
    const actor = { companyId: api.company, userId: String(id()) };
    const party = {
      name: 'Seller', gstin, street: 'East Road', city: 'Ahmedabad', pin: '380001', stateCode: '24',
      address: 'East Road, Ahmedabad, Gujarat, 380001',
    };
    const customer = {
      ...party, name: 'Buyer', gstin: '24ABCDE1234F2Z2', street: 'West Road', address: 'West Road, Ahmedabad, Gujarat, 380001',
    };
    const { lines, ...totals } = calculateSale({
      sellerStateCode: '24', placeOfSupply: '24',
      lines: [{ itemId: id(), unit: 'roll', description: 'Blanket', quantity: 2, hsn: '680610', rate: 100, gstRate: 18 }],
    });
    const invoice = {
      _id: id(), companyId: new mongoose.Types.ObjectId(api.company), kind: 'INVOICE', customerId: id(), seller: party, customer,
      shippingAddress: customer.address, date: '2025-04-02', placeOfSupply: '24', number: 'SI/2526/000001', requestId: String(id()),
      lines, totals, salesSign: 1, receivablePaise: totals.totalPaise, journal: salesJournal({ kind: 'INVOICE', totals }),
    };
    const uncertain = { ...invoice, _id: id(), number: 'SI/2526/000002', requestId: String(id()) };
    await SalesVoucher.collection.insertMany([invoice, uncertain]);
    const submit = (operation, bill = invoice, overrides = {}) => submitGovernment(actor, String(bill._id), {
      operation, environment: 'sandbox', confirmNumber: bill.number, vehicle: 'GJ01AB1234', vehicleType: 'R', distance: 100,
      ...overrides,
    });
    assert.deepEqual(await governmentStatus(invoice), { configured: true, environment: 'sandbox' });
    await assert.rejects(submit('IRN', invoice, { environment: 'production' }), { statusCode: 400 });
    await assert.rejects(submit('IRN', invoice, { confirmNumber: 'WRONG' }), { statusCode: 400 });
    await assert.rejects(submit('EWB'), { statusCode: 400 });
    assert.equal(api.calls.length, 0);

    const results = await Promise.allSettled([submit('IRN'), submit('IRN')]);
    assert.equal(results.filter(row => row.status === 'fulfilled').length, 1,
      results.map(r => r.reason?.stack).join('\n'));
    assert.equal(results.find(row => row.status === 'rejected').reason.statusCode, 409);
    assert.equal(api.documents.length, 1);
    assert.deepEqual(api.documents[0].DocDtls, { Typ: 'INV', No: invoice.number, Dt: '02/04/2025' });
    assert.equal(api.documents[0].ItemList[0].Unit, 'ROL');
    assert.equal(api.documents[0].ValDtls.TotInvVal, 236);
    await assert.rejects(submit('IRN'), { statusCode: 409 });
    await submit('EWB');
    await assert.rejects(submit('EWB'), { statusCode: 409 });
    assert.deepEqual(api.documents[1], { Irn: irn, TransMode: '1', Distance: 100, VehNo: 'GJ01AB1234', VehType: 'R' });
    const status = await governmentStatus(invoice);
    assert.equal(status.irn.status, 'SUCCESS');
    assert.equal(status.irn.irn, irn);
    assert.equal(status.irn.ackNo, String(registration.AckNo));
    assert.equal(status.irn.signedQRCode, registration.SignedQRCode);
    assert.equal(status.ewb.ewbNo, String(waybill.EwbNo));
    assert.equal(status.ewb.validTill, '2025-04-03T23:59:00.000+05:30');

    api.generation = () => response({ Status: 0, ErrorDetails: encode([{ ErrorCode: 1005 }]) });
    await assert.rejects(submit('IRN', uncertain), { code: 'NIC_REJECTED' });
    assert.equal((await governmentStatus(uncertain)).irn.status, 'REJECTED');
    api.generation = () => { throw new Error('network timeout'); };
    await assert.rejects(submit('IRN', uncertain), { statusCode: 502 });
    assert.equal((await governmentStatus(uncertain)).irn.status, 'UNKNOWN');
    await assert.rejects(submit('IRN', uncertain), { statusCode: 409 });
    await assert.rejects(submit('EWB', uncertain), { statusCode: 400 });
    assert.equal(api.documents.length, 4);
    const audit = await SalesSubmission.findOne({ voucherId: uncertain._id }).lean();
    assert.deepEqual(audit.attempts.map(attempt => attempt.status), ['REJECTED', 'UNKNOWN']);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
