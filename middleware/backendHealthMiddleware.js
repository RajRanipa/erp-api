import { randomUUID } from 'node:crypto';
import {
  backendAreaForPath, backendIncidentsEnabled, recordBackendIncident,
} from '../services/backendIncidentService.js';

const watchMs = 60_000;
const maxWatchedRequests = 256;
const timedOutBeforeFinishMs = 30_000;

export function makeBackendHealthMiddleware({ enabled = backendIncidentsEnabled,
  report = recordBackendIncident, delayMs = watchMs,
  watch = (work, duration) => setTimeout(work, duration).unref(),
  cancelWatch = clearTimeout, now = () => performance.now(),
} = {}) {
  let watching = 0;
  return function observeRequest(req, res, next) {
    const area = enabled() && backendAreaForPath(req.path);
    if (!area) return next();

    const incidentId = randomUUID();
    req.backendIncidentId = incidentId;
    const tenant = () => req.user?.companyId ?? (area === 'Gateway' ? process.env.GATEWAY_COMPANY_ID : undefined);
    const startedAt = now();
    const completeRequest = () => Boolean(req.user?.companyId || req.complete || req.readableEnded);
    let timer = null;
    let reported = false;
    const cancel = () => {
      if (timer === null) return;
      cancelWatch(timer);
      timer = null;
      watching -= 1;
    };

    if (watching < maxWatchedRequests) {
      watching += 1;
      timer = watch(() => {
        cancel();
        if (completeRequest()) reported = report({ incidentId, area, companyId: tenant(), type: 'stalled' });
      }, delayMs);
    }
    res.once('finish', () => {
      cancel();
      if (!reported && res.statusCode >= 500 && res.statusCode <= 599) {
        report({ incidentId, area, companyId: tenant(), type: res.locals.backendFailureType || 'server', statusCode: res.statusCode });
      }
    });
    res.once('close', () => {
      cancel();
      // Proxies can disconnect before the full watchdog deadline. Only count
      // slow closes after a request was received, not incomplete uploads/bodies.
      if (!res.writableFinished && !reported && completeRequest() && now() - startedAt >= timedOutBeforeFinishMs) {
        report({ incidentId, area, companyId: tenant(), type: 'stalled' });
      }
    });
    return next();
  };
}

export const backendHealthMiddleware = makeBackendHealthMiddleware();
