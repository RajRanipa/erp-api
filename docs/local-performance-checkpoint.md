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

## Gateway label performance

The API accepts the existing Pi payload and returns a label only after the inventory transaction commits. The gateway validates the company, blanket, warehouse, active packing BOM, packaging components and trace data in the same database session. A new receipt can use its inserted serial after commit. Recovery reads the committed serial. No PLC, HMI, printer or Atlas configuration changes are needed.

### Low-stock checks

Every successful inventory posting, including procurement, saves a small job in `inventoryalertchecks` in the stock transaction. Its ID is the inventory transaction ID. If writing the job fails, the transaction rolls back. A duplicate posting reuses the existing transaction. Blocked accounting issues keep their separate failure handling.

The Node.js process creates the collection and its index on startup. It checks for work at startup and every 10 seconds in batches of up to 20. Checks use current balances, so a temporary shortage resolved before the check can clear without an alert. The worker atomically replaces a pending check with the applicable email and push jobs. Existing delivery settings, permissions and hourly deduplication still apply. No separate worker service or paid queue is required.

Interrupted claims become eligible after two minutes. Failed checks stay queued with increasing retry delays up to 15 minutes. Look for `[inventory-alert:retry]` and `[inventory-alert:worker]` in the server log. A growing queue or repeatedly failing transaction ID warrants investigation. A rollback to the old application leaves outstanding checks waiting until the new worker runs again. Avoid deleting queue entries.

### Measuring a rollout

1. Compare a set of normal accepted Scale 1 rolls before and after each release. Match the same record ID on the Pi and in the backend. Separate the first capture after restart from the warm samples.
2. In Render, `[gateway:packed-receipt-timing]` reports `transactionMs` including the durable queue insert (`alertQueueMs`). Successful posts have no foreground threshold check (`alertMs=0`). All of these are included in `inventoryMs` and `ingestMs`.
3. Confirm one posted roll, one serial, one bag deduction and the matching physical label. Compare `nodeMs`, `httpMs`, `queueMs`, `claimMs`, `renderMs` and `usbMs` on the Pi. The server time is part of HTTP time. USB transfer completes before the printer necessarily finishes feeding paper.

In a disposable local replica set, the same good blanket with an active one-bag BOM and a minimum stock of one took 39 foreground commands before and 25 after the change. This count includes serial uniqueness checks, transaction commit and the durable queue write. With a synthetic 65 ms added per database command, five delayed samples per version had median ingestion times of 2.59 s and 1.75 s. This measures the API service in isolation. It excludes background work, network time to the Pi, physical weighing and printing.
