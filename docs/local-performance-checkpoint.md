# ERP performance and report delivery — local checkpoint

## Run the checks

Use a disposable MongoDB replica set named `orient_dispatch_test`, bound only to `127.0.0.1:28149`. Do not point these checks at the ERP database. The integration tests and benchmark use their own disposable databases; the benchmark does not start the cron, push, or email workers.

```sh
DISPATCH_LOCAL_MONGO_TEST=1 npm test
npm run benchmark:local -- 20
```

The HTTP benchmark uses the normal routes, authentication and API serialization, with a synthetic company, 240 items, 3,000 inventory/serial/production records, and 120 orders. It reports the median, p95, uncompressed response bytes, and MongoDB commands per request. It compares the old/default responses against opt-in list responses and fails if a compact view changes a returned value, pagination metadata, or row count. It does not predict Render, Atlas, phone, or printer timings.

Example from the completed 20-sample local run:

| Web list | Default → compact median | Default → compact JSON size |
| --- | ---: | ---: |
| Item Master | 5.12 → 2.38 ms | 163 → 42 KB |
| Stock dashboard lots | 5.92 → 3.64 ms | 44 → 29 KB |
| Serial registry | 4.37 → 3.61 ms | 44 → 21 KB |
| Purchase orders | 2.98 → 2.36 ms | 32 → 10 KB |
| Production orders | 11.59 → 3.84 ms | 290 → 38 KB |
| Office dispatch | 4.64 → 3.31 ms | 166 → 31 KB |

## Compatibility and behavior

- Existing clients get the same default response. The web catalog and item picker use named views; purchasing, production-order, and office-dispatch lists use summary views. Details, stock valuation, and drill-down records still use the full response. The purchasing forms that rely on order lines do not use the compact view.
- Inventory displays use current data; there is no stale stock cache. Stock search still accepts the old partial matches. Serial/packing trace fields and FIFO posting rules are retained.
- Campaign record paging and totals retain the existing shifts, quality and family filters, order, and rounding. The permissions list no longer syncs definitions on GET: startup seeds or repairs them before serving traffic, without changing company role grants.
- Gateway retries retain the production record and serial. Only a committed accepted blanket can return the printable Code 128 job. An unrecoverable stock or item mapping issue needs human review; retries are not allowed to post stock twice. Hardware verification still requires an actual Pi, scale, and printer.

## Production report delivery

In the web ERP, open **Settings → Production Reports** and choose the people who should receive the reports. Workspace owners can manage this, or grant **Manage production report recipients** to another role. Recipients must have active, verified accounts and production access. Nothing is broadcast to all users when the selection is empty. The schedule is **8:00 a.m. for Night** and **8:00 p.m. for Day**, India time; no production means no report is sent.

Email observes each recipient's email preference. Mobile notifications go only to selected users with a registered device and **Mobile notifications** enabled; tapping the notification opens the relevant shift inside the app. Have users sign in with the same ERP account and allow device notifications on an updated app. The backend requires the operations-notification worker (`ERP_OPERATION_NOTIFICATIONS_ENABLED=true`) plus the configured email and Firebase provider. iOS requires separate Firebase/APNs app setup and device testing; backend support does not ship an iOS app.

Before a live rollout, confirm a selected user receives a test shift report and an unselected user does not, confirm each API still points to the Singapore backend, and time one actual scale-to-label cycle including a replay. Run only one active scheduled-report service for the production database during cutover.
