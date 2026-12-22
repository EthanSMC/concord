# Rehearsing a single-writer cutover

The single container can leave the gateway without a ready upstream during replacement. Preflight reduces the work in that window. A rehearsal must measure the remaining gap. This checklist changes no deployed settings.

## Run the application check

Run `node --import tsx --test test/cutover.test.ts` with installed dependencies. The test warms a disposable in-memory instance and then opens a seeded temporary SQLite database twice, sequentially. It checks the release version, homepage, authorized board, a fresh event on each SSE connection and exactly one release announcement across both starts. It does not exercise the gateway, image startup or a migration from the previous version.

## Measure the gateway window in staging

1. Establish a baseline with the previous and candidate images, the same resource limits and gateway configuration, and a synthetic room. Use a disposable database. Start probes 30 seconds before replacement and keep them running until at least 30 seconds after recovery.
2. Repeat with both images already local. Pre-create the candidate on an isolated network with a separate disposable data mount and no outbound integrations. Confirm the expected version, homepage and room probes before discarding that warm-up instance. Never give a warm-up instance the live mount, a shared upstream alias, or real accounts.
3. Prepare the replacement and rollback configuration before stopping the old process. Verify a consistent SQLite backup and restore drill. Drain writes and take a final consistent backup before replacement. Confirm the old writer has stopped before starting exactly one candidate with the existing mount and gateway network. Keep writes closed until readiness and schema checks pass. Never forward an uncertain write twice.
4. Probe the candidate directly at short intervals during startup instead of waiting for a periodic container health check. Require three consecutive successful version and page checks and a working authenticated board and stream. Keep the gateway route unchanged. If a maintenance response is needed, rehearse a site-scoped 503 with Retry-After, no caching and no write replay. Count it as downtime. Do not change the shared gateway during this test.
5. Exercise one same-version restart and check the synthetic room has exactly one release notice. If readiness misses the rehearsed cutoff or data checks fail, stop the candidate before rollback. Use the prior image and configuration only with a compatible schema. With incompatible changes keep traffic closed and follow the verified recovery plan, accounting for writes before restoring any backup.

| Probe | Record separately |
| --- | --- |
| GET /health and GET / every 250 ms | Status, version match and usable HTML |
| GET /api/board every second with a test member | Status and expected room match |
| Persistent /api/events and reconnect | Disconnect time, successful reconnect, time to first new synthetic event and cursor gap reconciliation via board refresh |

Record only relative times, status counts and success flags. For each probe report the interval from last healthy sample to first sustained recovery, worst consecutive failures and timeouts. Treat the sample interval as measurement uncertainty. Compare baseline and warmed runs over at least three repetitions, using identical probes and load. Fail the rehearsal on data loss, duplicate announcements, concurrent writers, missing recovery or any unexplained regression. A shorter measured gap demonstrates mitigation. A single writer can still leave a gap.
