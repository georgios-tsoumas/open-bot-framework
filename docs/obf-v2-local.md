# OBF 2.0 local queued services

> Historical BullMQ experiment. Current Kafka delivery and retry behavior is documented in [ordered bot delivery retries](obf-delivery-retries.md) and [Kafka dispatch](obf-v2-kafka.md).

> Historical BullMQ experiment. The current implementation uses Kafka; use [the Kafka v2 guide](obf-v2-kafka.md) for startup and configuration. This file preserves the earlier experiment and measurements.

OBF 2.0 separates the HTTP API, bot dispatch workers and WebSocket gateways into independent Nest processes. BullMQ 5.81.6 stores bot work in Redis. Existing Redis activity streams retain bot replies for delivery and reconnect replay. The API no longer starts a socket server. The repository version and lockfile are 2.0.0; this is a local implementation, not a published release.

See [the restored-acknowledgement comparison](obf-v2-ack-comparison.md) for current validation and performance. The 32-partition configuration regressed sharply under slow-bot load; its socket protection does not make that dispatch configuration ready to replace the baseline.

## Runtime roles

```text
Webchat HTTP -> API -> BullMQ partitions -> Worker -> bot HTTP endpoint
bot callback -> API -> retained Redis activity stream -> Gateway -> Webchat WebSocket
```

All roles use the same `REDIS_URI` and `JWT_SECRET`. The API additionally requires the existing database, storage and public URL configuration. Workers and gateways do not connect to PostgreSQL or load the admin application. BullMQ queues and workers are managed through Nest lifecycle services; they run only in their assigned processes.

After `npm ci` and `npm run build`, start roles in separate terminals/processes:

```bash
# Existing database/storage settings must also be present for the API.
PORT=1986 npm run start:api
PORT=1987 SOCKET_PORT=1992 npm run start:gateway
PORT=1988 npm run start:worker
```

For one local command, `npm run start:local` launches all three roles and stops the group if one exits. Configure the common Redis, database, storage and JWT settings first. Optional `API_PORT`, `GATEWAY_HEALTH_PORT`, `WORKER_HEALTH_PORT` and `SOCKET_PORT` override the ports; the launcher defaults the public URLs to localhost unless explicitly provided.

`DIRECTLINE_HOST` must be a stable API URL reachable by the bot. `DIRECTLINE_SOCKET_URL` must be a stable gateway URL reachable by webchat clients. Keep those addresses stable across process restarts. `BIND_HOST=127.0.0.1` restricts the HTTP listeners for a local lab; the socket listener retains its existing interface binding behavior. Gateway and worker roles expose `/health`, `/health/ready` and `/health/load` on their HTTP ports. The API retains its database-aware health endpoints.

The Docker image contains all entry points. Override its command with `node dist/src/main-worker.js` or `node dist/src/main-gateway.js` for those roles. Running only the default API command is no longer a complete deployment. `BOT_DISPATCH_MODE=inline` is an explicit legacy benchmark mode; it is not the v2 default and still requires the separate socket gateway.

## Direct Line acknowledgement contract

A user activity POST waits for the bot HTTP acknowledgement. It returns HTTP 200 with exactly `{ "id": "..." }` after successful bot delivery. Bot errors, transport failures, timeouts and unconfirmed interrupted delivery return HTTP 502 with `{ "error": { "code": "BotError", "message": "Failed to send activity: bot returned an error" } }`. This matches the [Microsoft Direct Line send acknowledgement contract](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-direct-line-3-0-send-activity?view=azure-bot-service-4.0).

A bot reply and its HTTP acknowledgement are independent: an early reply does not complete the POST, and a delayed reply does not hold a successfully acknowledged POST open. Replies continue through the standard activity stream. Clients need no delivery-state extension.

The API waits asynchronously on persisted worker outcomes, batching receipt reads across pending HTTP requests every 20ms. It never substitutes queue acceptance for successful delivery. Both the total send deadline (queue time included) and the bot HTTP timeout are bounded. Workers cannot start a send after its deadline; an atomic attempt claim also cancels still-queued work when the API deadline expires. Already-started bot processing is not automatically repeated after an interrupted worker.

Use the same `Idempotency-Key` header when retrying a JSON activity submission. Within the configured receipt retention, an identical request returns the original activity ID. Reusing the key with a different activity returns 409. Without a key, a new submission is a new activity. Enqueue timeouts can have ambiguous outcomes, so a failed submission should be retried with that same key. Multipart uploads currently use the existing upload path without this retry header support.

The following states are internal Redis receipts for diagnostics and recovery. They are not added to Direct Line responses and have no public delivery-status route.

| State | Meaning |
| --- | --- |
| `queued` | Accepted, awaiting a worker |
| `dispatching` | A worker claimed the external HTTP attempt |
| `acknowledged` | Bot endpoint returned HTTP success; this does not assert that a reply reached the client |
| `rejected` | Bot returned an HTTP error, or a terminal failure prevented dispatch |
| `uncertain` | Timeout, connection/server error, or recovered interrupted attempt; bot processing may already have happened |
| `expired` | Work exceeded its queue age before dispatch; the bot was not called |

Receipts expire after the configured retention period.

Workers record an attempt marker before the HTTP call. A recovered job with an existing marker is not automatically sent again: it becomes acknowledged/rejected if that result was recorded, otherwise uncertain. This intentionally trades automatic redelivery for avoiding duplicate bot side effects. It can classify a message as uncertain even if the worker crashed just before sending. Resolving uncertain delivery and explicitly retrying it is a separate application decision. The worker passes the activity ID as an HTTP `Idempotency-Key`, but does not assume HBF implements deduplication.

## Ordering and capacity

Conversations hash into fixed BullMQ partitions. Each partition has global concurrency one, even with multiple worker processes. This preserves normal FIFO dispatch and provides independent processing across partitions. Conversations sharing a partition can block each other. Recovery, delayed retries and uncertain external side effects are not an exactly-once or strict business-order guarantee; an application requiring that guarantee needs bot-side deduplication and reconciliation.

`DISPATCH_SHARDS` is persisted with the queue prefix. Starting a role with a different partition count fails rather than silently abandoning/rerouting pending work. To change it, drain the old topology and migrate to a new `DISPATCH_PREFIX` deliberately.

| Setting | Default |
| --- | --- |
| `DISPATCH_PREFIX` | `obf-v2` |
| `DISPATCH_SHARDS` | 32 |
| `DISPATCH_MAX_PENDING` | 4096 across all partitions/producers |
| `DISPATCH_MAX_AGE_MS` | 60000 |
| `DISPATCH_RETENTION_SECONDS` | 86400 for delivery/attempt/idempotency receipts |
| `BOT_HTTP_TIMEOUT_MS` | 5000 |
| `DISPATCH_SEND_TIMEOUT_MS` | 15000, includes queue time; a local policy, not a claimed Microsoft timeout |
| `DISPATCH_LOCK_MS` | 30000 |

An atomic Redis reservation limits pending work; capacity exhaustion returns 503. Completion releases the reservation. Workers reconcile orphan reservations after the producer deadline. Producer operations use a finite Redis deadline; workers reconnect and recover stalled jobs. Completed/failed BullMQ job retention is bounded by age and 10,000 jobs per partition. Receipt keys have TTLs and still require an explicit memory budget at the expected message rate. Capacity limits do not reserve CPU, isolate tenants, or eliminate the shared Redis memory limit.

Longer bot acknowledgement time requires proportionally more active dispatch capacity to maintain a fixed throughput. For example, 50 messages/s with 4.5s acknowledgement time requires about 225 concurrent calls to avoid sustained backlog. The default 32 partitions will not create that many calls; requests queue and eventually fail at their deadline. Conversations sharing a partition also wait behind each other. The comparison retains this default so its cost is visible, rather than silently tuning it away.

## Redis durability

Use persistence and `maxmemory-policy=noeviction`. The local lab uses Redis 7 with AOF, `appendfsync always`, a persistent Docker volume, and a 512MiB memory limit. Its fixed port is essential for crash/restart tests: Docker can reassign an automatically allocated published port when the container restarts.

A Redis acknowledgement provides the guarantee of its configured persistence/replication policy. This implementation does not add a separate database outbox or claim zero loss under every Redis failure. A shared Redis logical database or prefix does not isolate memory or eviction policy. Production Redis settings have not been changed.

## Reproducible local verification

On helvia-private the isolated checkout is `/home/azureuser/hbf/open-bot-framework-worktrees/websocket-resilience`, branch `codex/obf-v2-bullmq`.

```bash
# Dedicated test resources only; these names/ports must not refer to production.
docker run -d --name obf-v2-redis-20261203 \
  -p 127.0.0.1:26389:6379 -v obf-v2-redis-20261203:/data redis:7-alpine \
  redis-server --appendonly yes --appendfsync always --maxmemory 512mb --maxmemory-policy noeviction
docker run -d --name obf-v2-postgres-20261203 -p 127.0.0.1:25439:5432 \
  -e POSTGRES_PASSWORD=obf-local-test-only -e POSTGRES_DB=obf_v2 postgres:16-alpine

export OBF_TEST_REDIS_URI=redis://127.0.0.1:26389
npm run build
npm test -- --runInBand
TEST_REDIS_CONTAINER=obf-v2-redis-20261203 \
  node load-tests/resilience/v2-run.cjs /tmp/obf-v2-results
node load-tests/resilience/v2-full-smoke.cjs /tmp/obf-v2-full-smoke
```

If the test containers already exist, start them instead of running duplicate containers. `v2-run.cjs` deliberately kills and restarts only the explicitly named local test Redis when `TEST_REDIS_CONTAINER` is set. Its API fixture uses real OBF code with fixture credential/bot lookup; gateway and workers boot their actual standalone modules. `v2-full-smoke.cjs` additionally boots the actual API entry point against PostgreSQL, logs in, creates bot credentials and a webchat site, exchanges real tokens and checks the bot acknowledgement separately from the reply. It tests the multipart activity route with no file attachments; file storage is configured with an unused test endpoint and is not exercised. Set `OBF_TEST_DIRECTLINE_MODULE_DIR` to an installed `botframework-directlinejs` package directory to include the actual JavaScript client's send/reply/error checks. Credentials remain in memory and are not printed to reports.

Results are under `/home/azureuser/obf-resilience-results/v2-*`. Runs named `v2-ack-*` exercise the restored acknowledgement contract. Older `v2-fixed-port`, `v2-load` and full-smoke reports used the superseded queue-acceptance contract: their POST latencies must not be used as bot-acknowledgement performance. No production service or configuration was changed, and no branch has been pushed.

Historical results before acknowledgement restoration on 3 December 2026 (superseded contract):

- 153 tests across 18 suites passed, including real-Redis dispatch admission, concurrent idempotency, competing-worker ordering, expiry and uncertain-attempt recovery.
- All six process-failure scenarios passed, including API restart, worker kill after bot receipt, Redis kill/restart with 64 queued messages, rejection of six excess submissions, and gateway restart/replay.
- The real PostgreSQL/API/credential smoke test accepted a message in 33ms with a bot acknowledgement delayed 5.5s, then received its reply after approximately 5.6s. The delivery receipt became acknowledged.
- A separate v2 load run held 600 WebSockets open and sent 3,000 activities at 50/s. All replies arrived. API acceptance p95 was 83ms with AOF `appendfsync always`. This is a one-minute local load test, not a production capacity ceiling. A single API, worker and gateway process were used; worker recovery checks replaced processes during earlier stages of the same run.
