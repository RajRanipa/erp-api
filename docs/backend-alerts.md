# Backend incident alerts

- The server queues alerts for HTTP 5xx responses, monitored requests that are still running after 60 seconds, important background worker failures, and database reconnections after at least ten seconds. Normal 4xx errors and notification-provider delivery failures don't create backend incident alerts.
- The role check is workspace-scoped. Only active, verified workspace owners and explicitly configured developer accounts with active membership in that workspace can receive incidents. Mobile and email opt-in settings still apply. Ordinary Operations Alerts access does not grant access to backend incidents.
- A notification contains the ERP area, a fixed error category, the HTTP status when applicable, a UTC timestamp, and a server-generated incident ID. Search your backend logs for that incident ID. Notifications never contain stack traces, customer records, tokens, request URLs, or request bodies.
- The server queues at most one notification per workspace and area per 15-minute window, with a separate durable job for each delivery channel. If the condition persists, a later window may produce another alert. An interruption writing the outbox is retried in the server process with bounded backoff.

## Render configuration

1. Enable `ERP_OPERATION_NOTIFICATIONS_ENABLED=true` and configure the existing email/Firebase providers. Backend incident alerts are enabled with this worker unless `ERP_BACKEND_ALERTS_ENABLED=false`.
2. Set `ERP_BACKEND_ALERT_COMPANY_ID` to the workspace that owns the service for incidents without a trusted authenticated tenant, such as authorization infrastructure failure or a database reconnection. If it is unset, such incidents are not sent to other workspaces. Gateway incidents can use the existing `GATEWAY_COMPANY_ID`.
3. Optional: set `ERP_BACKEND_ALERT_DEVELOPER_USER_IDS` to a comma-separated list of ERP user IDs for your developer accounts. Each one still needs active membership in the incident's workspace. Leave it unset if only owners should receive alerts.
4. Sign into Orient Factory, allow Android notifications, and enable mobile or registered-email notifications as desired.

Run a separate uptime check outside Render against `GET /readyz` to detect a stopped or unreachable backend or an unavailable MongoDB connection. The route returns only `200 ready` or `503 not ready` after a bounded MongoDB ping. The ERP cannot queue or deliver its own alert when its process is down, MongoDB remains unavailable, or both outbound notification services are unavailable. Use an independent monitor with its own delivery path for those cases.
