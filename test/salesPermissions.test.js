import test from 'node:test';
import assert from 'node:assert/strict';
import { readSales, authorizeVoucher } from '../routes/salesRoutes.js';

test('sales permissions separate order entry, money, audit, tax submission and reversal', () => {
  function check(middleware, permissions, kind = 'INVOICE', companyId = 'tenant') {
    const req = { user: { permissions, companyId }, body: { kind } };
    const response = { status: status => ({ json: () => status }) };
    return middleware(req, response, () => 200);
  }
  assert.equal(check(readSales, ['salesorders:submit','salesorders:manage','dispatch:manage']), 403);
  assert.equal(check(readSales, ['sales:post'], undefined, null), 403);
  for (const grant of ['read','post','reverse','gst','close','full']) {
    const perms = ['sales:' + grant];
    assert.equal(check(readSales, perms), 200);
    assert.equal(check(authorizeVoucher, perms, 'REVERSAL'), ['reverse','full'].includes(grant) ? 200 : 403);
    for (const kind of ['INVOICE','RECEIPT','CREDIT_NOTE','DEBIT_NOTE','REFUND']) {
      assert.equal(check(authorizeVoucher, perms, kind), ['post','full'].includes(grant) ? 200 : 403);
    }
  }
});
