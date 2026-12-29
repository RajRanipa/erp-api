import assert from 'node:assert/strict';
import test from 'node:test';
import manufacturingRoutes from '../routes/manufacturingRoutes.js';

function authorize(method, path, permissions) {
  const layer = manufacturingRoutes.stack.find(({ route }) => route?.methods[method]
    && [route.path].flat().includes(path));
  assert.ok(layer, `${method.toUpperCase()} ${path} must be registered`);
  const response = { status: status => ({ json: () => status }) };
  return layer.route.stack[0].handle({ user: { permissions } }, response, () => 200);
}

test('BOM endpoints and recipe aliases enforce independent BOM permissions', () => {
  for (const base of ['/boms', '/recipes']) {
    for (const [method, suffix, required] of [
      ['get', '', 'bom:read'],
      ['get', '/:id', 'bom:read'],
      ['post', '', 'bom:create'],
      ['patch', '/:id', 'bom:update'],
      ['patch', '/:id/activate', 'bom:activate'],
      ['delete', '/:id', 'bom:delete'],
    ]) {
      const path = base + suffix;
      assert.equal(authorize(method, path, [required]), 200);
      assert.equal(authorize(method, path, ['production:full', 'items:full']), 403);
      if (method !== 'get') assert.equal(authorize(method, path, ['bom:read']), 403);
    }
  }
  assert.equal(authorize('patch', '/boms/:id/activate', ['bom:update']), 403);
  assert.equal(authorize('patch', '/boms/:id', ['bom:create']), 403);
});

test('production orders have a separate BOM picker for order creation', () => {
  assert.equal(authorize('get', '/orders/bom-options', ['production:create']), 200);
  assert.equal(authorize('get', '/orders/bom-options', ['bom:read']), 403);
  assert.equal(authorize('post', '/orders', ['bom:create']), 403);
  assert.equal(authorize('get', '/orders', ['bom:read']), 403);
});

test('Board demand and production planning are gated independently of Sales Orders', () => {
  const demand = '/orders/board-sales-demand';
  const plan = `${demand}/:salesOrderId/plan`;
  assert.equal(authorize('get', demand, ['production:read']), 200);
  assert.equal(authorize('get', demand, ['salesorders:manage', 'salesorders:submit']), 403);
  assert.equal(authorize('post', plan, ['production:read']), 403);
  assert.equal(authorize('post', plan, ['production:create']), 403);
  assert.equal(authorize('post', plan, ['production:read', 'production:create']), 200);
  assert.equal(authorize('post', plan, ['production:full']), 200);
});

test('BOM writers can look up items for drafts', () => {
  const path = '/boms/item-options';
  assert.equal(authorize('get', path, ['bom:create']), 200);
  assert.equal(authorize('get', path, ['bom:update']), 200);
  assert.equal(authorize('get', path, ['bom:read']), 403);
  assert.equal(authorize('get', path, ['production:full']), 403);
});
