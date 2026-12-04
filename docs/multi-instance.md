# Multi-instance DirectLine (HAP-645)

For OBF 2.0's separate API, Kafka worker and gateway roles, use [the Kafka deployment guide](obf-v2-kafka.md). The delivery/replay rules below still apply; the old combined-replica launch examples are historical.

Changes originate in `georgios-tsoumas/open-bot-framework`, targeting `develop`.
The Helvia fork synchronizes from that branch after merge. Its deployment pipeline
is maintained in the fork and is not introduced by this change.

## Delivery and replay

All replicas share Redis. Each gateway subscribes to the conversations whose
WebSockets it holds. Bot replies and accepted user echoes are stored and published
atomically; the receiving HTTP replica need not own the client's socket.

Activity IDs remain `<conversationId>|<sequence>`. The sequence is allocated by
Redis with a 24-hour idle TTL; conversation GET never changes it. Delivery order
uses a separate opaque `v2:<Redis stream ID>` watermark, so a delayed lower-ID
activity can still be recovered after reconnect. Clients must retain watermarks
as strings. Typing has no watermark and is not stored.

History is retained for five minutes. Subscription completes before replay starts;
live publications queue during replay and duplicate cursors are suppressed.
Subscriber loss closes sockets with code 1011 to trigger reconnect and replay.
A five-minute per-invocation receipt prevents duplicate publication when Redis
automatically resends an unacknowledged command. It is not HTTP retry idempotency.

Redis keys are the raw conversation ID for the activity counter,
`obf:conv:<id>:stream` for history, and
`obf:conv:<id>:stream:publication:<uuid>` for retry receipts. The
`obf:conv:<id>` channel carries live publications. Legacy sorted-set history at
`obf:conv:<id>:activities` remains readable for numeric reconnect watermarks.
Rate-limit counters are shared under `obf:rl:`.

## Deployment requirements

- Redis >=6.2 and `REDIS_URI` are required. There is no in-memory fallback.
- The first cutover must not mix old numeric-watermark publishers/gateways with
  v2 replicas. Stop old traffic before starting the new version, retain Redis,
  and complete cutover within the five-minute replay window. Subsequent v2-compatible
  releases can roll normally. Existing historical message gaps cannot be repaired.
- Route HTTP on `PORT` (default 1986) and WebSockets on `SOCKET_PORT` (1992 in
  the example configuration). `DIRECTLINE_SOCKET_URL` must route to the socket
  listener, and ingress WebSocket idle timeout must exceed 20 seconds.
- Use `/health` for liveness and `/health/ready` for readiness. Readiness checks
  Redis commands, subscriber status and the database, and returns 503 while draining.
- Point the load balancer probe at `GET /health/load` on `PORT`, healthy = 200.
  It runs the readiness checks and returns `sockets` (open WebSockets on this pod)
  and `maxSockets`. It answers 503 with status `draining`, `fail` (a check is down)
  or `full` (socket or aggregate buffer capacity reached). `sockets` counts actual
  transports, including ones closing after replacement. Unset `MAX_WS_CONNECTIONS`
  means no socket-count cap (`maxSockets: null`). The gateway also refuses new
  upgrades with HTTP 503 at capacity, independently of probe timing. If the LB has a separate backend for
  `SOCKET_PORT`, point its probe at the same HTTP path and port.
- On shutdown, readiness fails and new sockets are refused before the gateway
  waits `SHUTDOWN_DRAIN_MS` (default 5000), then closes sockets with code 1001.
  Remaining transports are terminated after `WS_CLOSE_TIMEOUT_MS` (default 1000).
  The termination grace period must exceed drain plus close time and allow Redis cleanup.
- Schema synchronization is disabled. TypeORM runs pending migrations before
  listening. The baseline supports PostgreSQL and MySQL. Migration execution is
  not serialized across replicas; validate concurrent startup and existing-schema
  compatibility on the target database before release.
- The upstream test workflow does not deploy. Before the fork deploys, configure
  the coordinated cutover and require the regression tests to pass in its pipeline.

## Validation

See [connection resilience experiments](websocket-resilience-experiment.md) for buffering,
heartbeat and replay limits, controlled bot delays, and the three-process test harness.
`/health/load` also reports reserved application `bufferedBytes` and cumulative gateway
event counters. A send-error counter counts failed writes, not unique disconnected clients.

Run `npm run build` and `OBF_TEST_REDIS_URI=redis://127.0.0.1:6379 npm test -- --runInBand`.
The integration suite runs two independent HTTP/WebSocket applications against
real Redis, using a local bot HTTP endpoint and fixtures for database lookups and
storage. It covers concurrent and delayed publication, reconnect, authorization,
numeric cursor transition, counter expiry, subscriber loss and command resend.

Set `OBF_TEST_DIRECTLINE_MODULE_DIR` to an existing `botframework-directlinejs`
installation to include the optional SDK compatibility test. Without a Redis URI,
the integration suite is skipped; the upstream workflow supplies Redis explicitly.

These tests do not validate a full database-backed application boot, Kubernetes
rollout, production load or the 200ms latency target. The inherited 24-hour counter
expiry can repeat activity IDs, even though delivery cursors continue independently.
