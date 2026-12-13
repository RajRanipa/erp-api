import { randomUUID } from 'node:crypto';
import { queueOperationsAlert } from './operationsAlertService.js';
import { BACKEND_FAILURE_TYPES, classifyBackendError } from '../utils/backendIncidentDetails.js';

export const backendIncidentsEnabled = () => (
  process.env.ERP_OPERATION_NOTIFICATIONS_ENABLED === 'true'
  && process.env.ERP_BACKEND_ALERTS_ENABLED !== 'false'
);

const routeAreas = new Map([
  ['/auth/gateway', 'Gateway'], ['/gateway', 'Gateway'], ['/auth', 'Authentication'],
  ['/api/campaigns', 'Campaigns'], ['/api/company', 'Company settings'],
  ['/api/dispatch', 'Dispatch'], ['/api/inventory', 'Inventory'], ['/api/item-master', 'Item Master'],
  ['/api/manufacturing', 'Manufacturing'], ['/api/myaccount', 'Account settings'],
  ['/api/parties', 'Business Partners'], ['/api/permissions', 'Permissions'],
  ['/api/procurement', 'Procurement'], ['/api/production', 'Production Reports'],
  ['/api/sales-orders', 'Sales orders'], ['/api/uploads', 'Uploads'],
  ['/api/users', 'Users'], ['/api/warehouses', 'Warehouses'],
]);
const knownAreas = new Set([...routeAreas.values(), 'Database']);
const validCompanyId = value => /^[a-f\d]{24}$/i.test(String(value ?? ''));
const coolDownMs = 15 * 60_000;
const retryDelays = [10_000, 30_000, 60_000];

export function backendAreaForPath(path) {
  if (typeof path !== 'string') return null;
  // Notification endpoints intentionally do not trigger another notification.
  for (const [prefix, area] of routeAreas) {
    if (path === prefix || path.startsWith(`${prefix}/`)) return area;
  }
  return null;
}

const later = (work, delay) => setTimeout(work, delay).unref();

export function createBackendIncidentReporter({ queue = queueOperationsAlert,
  now = Date.now, schedule = later, enabled = backendIncidentsEnabled,
  fallbackCompanyId = () => process.env.ERP_BACKEND_ALERT_COMPANY_ID,
  logger = (...message) => console.error(...message),
} = {}) {
  // Per-instance bounds prevent a fault storm from creating unbounded promises or retries.
  // The durable outbox also deduplicates by workspace, area and window across server instances.
  const observed = new Map();
  let pending = 0;
  return function record({ area, companyId, type, statusCode, incidentId: correlationId } = {}) {
    if (!enabled() || !knownAreas.has(area) || !Object.hasOwn(BACKEND_FAILURE_TYPES, type)) return false;
    const scope = companyId == null ? fallbackCompanyId() : companyId;
    if (!validCompanyId(scope) || pending >= 32) return false;
    const tenant = String(scope).toLowerCase();
    const timestamp = now();
    for (const [key, expiresAt] of observed) {
      if (expiresAt <= timestamp) observed.delete(key);
    }
    const window = Math.floor(timestamp / coolDownMs);
    const key = `backend:${area.toLowerCase().replaceAll(' ', '-')}:${window}`;
    if (observed.has(`${tenant}:${key}`) || observed.size >= 1024) return false;
    observed.set(`${tenant}:${key}`, (window + 1) * coolDownMs);

    pending += 1;
    // HTTP middleware creates this value itself; it is not the externally supplied X-Request-ID.
    const incidentId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(correlationId || '')
      ? correlationId : randomUUID();
    const occurredAt = new Date(timestamp).toISOString();
    const httpStatus = Number.isInteger(statusCode) && statusCode >= 500 && statusCode <= 599 ? statusCode : null;
    const details = { incidentId, area, failure: BACKEND_FAILURE_TYPES[type], occurredAt, httpStatus };
    logger('[backend:incident]', details);
    const alert = {
      key, companyId: tenant, source: 'backend',
      title: type === 'recovered' ? 'ERP database recovered' : 'ERP backend needs attention',
      body: `${details.area}: ${details.failure}${httpStatus ? ` (HTTP ${httpStatus})` : ''}.\nUTC: ${occurredAt}\nIncident ID: ${incidentId}`,
    };
    const persist = async (attempt = 0) => {
      try {
        if (enabled()) await queue(alert);
      } catch {
        if (attempt < retryDelays.length) {
          schedule(() => persist(attempt + 1), retryDelays[attempt]);
          return;
        }
        logger('[backend:incident-not-queued]', { incidentId });
      }
      pending -= 1;
    };
    // A request, worker, or database listener never waits on the alert outbox.
    schedule(() => persist(), 0);
    return true;
  };
}

export const recordBackendIncident = createBackendIncidentReporter();

export function reportBackendWorkerFailure(area, error, companyId) {
  return recordBackendIncident({ area, companyId, type: classifyBackendError(error) });
}

export function watchBackendDatabase(connection, { report = recordBackendIncident, now = Date.now } = {}) {
  let disconnectedAt = null;
  connection.on('disconnected', () => { disconnectedAt ??= now(); });
  connection.on('connected', () => {
    const startedAt = disconnectedAt;
    disconnectedAt = null;
    if (startedAt !== null && now() - startedAt >= 10_000) {
      report({ area: 'Database', type: 'recovered' });
    }
  });
}
