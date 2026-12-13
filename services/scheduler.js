import cron from 'node-cron';
import { DateTime } from 'luxon';
import { fetchAndSendReport } from './productionReportService.js';
import { companiesReceivingProductionReports } from './productionReportRecipients.js';
import { reportBackendWorkerFailure } from './backendIncidentService.js';

const timezone = 'Asia/Kolkata';
export function startReportScheduler() {
  if (process.env.ERP_REPORT_SCHEDULER_ENABLED === 'false') return;
  const run = shift => async () => {
    const date = DateTime.now().setZone(timezone).toISODate();
    try {
      for await (const companyId of companiesReceivingProductionReports()) {
        try {
          await fetchAndSendReport(shift, companyId, { scheduled: true, date });
        } catch (error) {
          reportBackendWorkerFailure('Production Reports', error, companyId);
          console.error('[production-report:schedule-company]', { companyId: String(companyId), shift, errorType: error?.name });
        }
      }
    } catch (error) {
      reportBackendWorkerFailure('Production Reports', error);
      console.error('[production-report:schedule]', { shift, errorType: error?.name });
    }
  };
  cron.schedule('0 8 * * *', run('NIGHT'), { timezone });
  cron.schedule('0 20 * * *', run('DAY'), { timezone });
}

