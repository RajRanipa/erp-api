import assert from 'node:assert/strict';
import test from 'node:test';
import itemMasterRoutes from '../routes/itemMasterRoutes.js';

function passes(path, method, user, query = {}) {
  const handlers = itemMasterRoutes.stack.find(layer =>
    layer.route?.path === path && layer.route.methods[method]).route.stack.map(layer => layer.handle);
  let status = 200;
  const res = { status(value) { status = value; return this; }, json() {} };
  let index = 0;
  const visit = () => {
    if (index < handlers.length - 1) handlers[index++]({ user, query }, res, visit);
  };
  visit();
  return status;
}

test('owner-only Item Master keeps the role-gated item pickers and dispatch details available', () => {
  const operator = { permissions: ['items:full'] };
  const owner = { isOwner: true };
  assert.equal(passes('/items', 'get', operator, { view: 'catalog' }), 403);
  assert.equal(passes('/items', 'get', operator), 403);
  assert.equal(passes('/items', 'get', owner, { view: 'catalog' }), 200);
  assert.equal(passes('/items', 'get', operator, { view: 'picker' }), 200);
  assert.equal(passes('/items', 'get', {}, { view: 'picker' }), 403);
  for (const path of ['/items/options', '/items/:id', '/setup']) {
    assert.equal(passes(path, 'get', operator), 200);
  }
  for (const [path, method] of [['/items', 'post'], ['/items/:id', 'put'], ['/items/:id', 'delete'],
    ['/items/:id/edit-context', 'get'], ['/items/:id/packing-options', 'put']]) {
    assert.equal(passes(path, method, operator), 403);
    assert.equal(passes(path, method, owner), 200);
  }
});
