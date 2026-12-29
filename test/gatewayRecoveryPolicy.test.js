import assert from 'node:assert/strict';
import test from 'node:test';
import { gatewayFailureResult, gatewayRecoveryFields } from '../services/gatewayRecoveryPolicy.js';
import { canReceiveOperationsAlerts } from '../services/operationsAlertPermissions.js';
import { AppError } from '../utils/errorHandler.js';

const now = new Date('2026-12-11T09:00:00Z');
const value = (fields, key) => fields[`inventoryRecovery.${key}`];

test('an outstanding BOM stays eligible for rechecking beyond the technical retry limit', () => {
  const held = gatewayRecoveryFields({ inventoryRecovery: { attempts: 4 } }, {
    status: 'PENDING_MAPPING', missingBom: true, failureCode: 'FINISHED_GOOD_BOM_REQUIRED',
  }, now);
  assert.equal(value(held, 'failureCode'), 'FINISHED_GOOD_BOM_REQUIRED');
  assert.equal(+value(held, 'nextAttemptAt'), +now + 5 * 60_000);
  assert.equal(value(held, 'reviewRequired'), false);
  assert.equal(value(held, 'alertPendingAt'), null);
});

test('technical faults retry twice with backoff, then create a single review marker', () => {
  const error = gatewayFailureResult(new Error('raw internal stack detail'));
  assert.equal(error.retryTechnical, true);
  assert.doesNotMatch(error.message, /raw internal/);
  for (const [previous, delay] of [[0, 60_000], [1, 300_000]]) {
    const fields = gatewayRecoveryFields({ inventoryRecovery: { attempts: previous } }, error, now);
    assert.equal(+value(fields, 'nextAttemptAt'), +now + delay);
    assert.equal(value(fields, 'reviewRequired'), false);
  }
  const exhausted = gatewayRecoveryFields({ inventoryRecovery: { attempts: 2 } }, error, now);
  assert.equal(value(exhausted, 'attempts'), 3);
  assert.equal(value(exhausted, 'reviewRequired'), true);
  assert.equal(value(exhausted, 'nextAttemptAt'), null);
  assert.equal(value(exhausted, 'alertPendingAt'), now);
  const repeatedManual = gatewayRecoveryFields({ inventoryRecovery: { attempts: 3, reviewRequired: true } }, error, now);
  assert.equal(value(repeatedManual, 'alertPendingAt'), null);
});

test('lot conflicts and missing mappings go directly to review without weakening validation', () => {
  const result = gatewayFailureResult(new AppError('Lot conflict', { statusCode: 409,
    code: 'LOT_IDENTITY_CONFLICT', details: { differingFields: ['unit cost'] } }));
  assert.equal(result.retryTechnical, false);
  assert.match(result.message, /unit cost/);
  for (const failure of [result, { status: 'PENDING_MAPPING' }]) {
    const fields = gatewayRecoveryFields({}, failure, now);
    assert.equal(value(fields, 'reviewRequired'), true);
    assert.equal(value(fields, 'alertPendingAt'), now);
  }
  assert.equal(value(gatewayRecoveryFields({}, { posted: true }, now), 'reviewRequired'), false);
});

test('operations alert permissions require both the alert grant and source access', () => {
  assert.equal(canReceiveOperationsAlerts({ role: { isOwner: true } }, 'gateway'), true);
  assert.equal(canReceiveOperationsAlerts({ permissions: ['gateway:read'] }, 'gateway'), false);
  for (const permission of ['inventory:receipt', 'inventory:full', 'gateway:replay']) {
    assert.equal(canReceiveOperationsAlerts({ permissions: ['notifications:operations', permission] }, 'gateway'), false);
  }
  const reviewer = { permissions: ['notifications:operations', 'gateway:read'] };
  assert.equal(canReceiveOperationsAlerts(reviewer), true);
  assert.equal(canReceiveOperationsAlerts(reviewer, 'gateway'), true);
  assert.equal(canReceiveOperationsAlerts(reviewer, 'inventory'), false);
  const reader = { permissions: ['notifications:operations', 'inventory:read'] };
  assert.equal(canReceiveOperationsAlerts(reader, 'inventory'), true);
  assert.equal(canReceiveOperationsAlerts(reader, 'gateway'), false);
  assert.equal(canReceiveOperationsAlerts(reader, 'production'), false);
});
