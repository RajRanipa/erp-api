import assert from 'node:assert/strict';
import test from 'node:test';
import { ALL_PERMISSION_KEYS, PERMISSION_CATALOG } from '../config/permissionCatalog.js';
import { boardAlertSources, canReceiveOperationsAlerts } from '../services/operationsAlertPermissions.js';

const receives = (source, ...permissions) => canReceiveOperationsAlerts({ permissions }, source);
const receive = 'board:notifications:receive';
const manager = 'board:notifications:manager';

test('the Board manager audience is assignable from the Board permission group', () => {
  assert.ok(ALL_PERMISSION_KEYS.includes(manager));
  assert.equal(PERMISSION_CATALOG.find(({ key }) => key === manager).module, 'board');
});

test('only managers with sales visibility and Board alerts receive new sales demand', () => {
  assert.equal(receives('board_orders', receive, manager, 'board:orders:read'), true);
  assert.equal(receives('board_orders', receive, 'board:orders:read', 'board:plans:create'), false);
  assert.equal(receives('board_orders', receive, manager, 'salesorders:manage'), false);
  assert.equal(receives('board_orders', manager, 'board:orders:read'), false);
});

test('stage handoffs require both visibility and the matching work grant', () => {
  for (const [source, read, work] of [
    ['board_mixing', 'board:mixing:read', 'board:mixing:create'],
    ['board_drawing_planned', 'board:drawing:read', 'board:drawing:update'],
    ['board_drawing', 'board:drawing:read', 'board:drawing:update'],
    ['board_drying', 'board:drying:read', 'board:drying:update'],
    ['board_edging', 'board:edging:read', 'board:edging:update'],
    ['board_packing', 'board:packing:read', 'board:packing:update'],
  ]) {
    assert.equal(receives(source, receive, read, work), true, source);
    assert.equal(receives(source, receive, read), false, source);
    assert.equal(receives(source, receive, work), false, source);
    assert.equal(receives(source, read, work), false, source);
    assert.equal(receives(source, receive, manager, 'board:plans:read'), false, source);
    assert.equal(receives(source, 'notifications:operations', 'production:full'), false, source);
  }
  assert.equal(receives('board_release', receive, 'board:plans:release', 'board:drawing:read'), true);
  assert.equal(receives('board_release', receive, 'board:plans:release', 'board:plans:read'), true);
  assert.equal(receives('board_release', receive, 'board:plans:release'), false);
});

test('packing and reject updates go to managers who can view plans', () => {
  for (const source of ['board_packed', 'board_rejects']) {
    assert.equal(receives(source, receive, manager, 'board:plans:read'), true, source);
    assert.equal(receives(source, receive, 'board:plans:read'), false, source);
    assert.equal(receives(source, receive, manager, 'board:orders:read'), false, source);
  }
});

test('Board recipients can enable operations alerts and owners keep access', () => {
  assert.equal(receives(null, receive, manager, 'board:orders:read'), true);
  assert.equal(receives(null, receive, 'board:drawing:read', 'board:drawing:update'), true);
  assert.equal(receives(null, receive, manager), false);
  for (const source of boardAlertSources) {
    assert.equal(canReceiveOperationsAlerts({ isOwner: true }, source), true, source);
  }
});
