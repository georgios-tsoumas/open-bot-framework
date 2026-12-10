# Controlled bot and connection experiments

For successful deliveries with a slow minority and failing bot health, see the
[minority-tail emulator](../../docs/minority-tail-emulator.md). It includes a
separate legitimate 10–12-second LLM control and reports protection failures
independently of delivery success.

For Kafka v2, use `TEST_V2=1` and `OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092`. The harness starts one API, one Kafka worker and one gateway, creates a dedicated test topic and deletes it afterward. The default is 32 Kafka partitions and 256 bot calls per worker; override `KAFKA_DISPATCH_PARTITIONS` / `DISPATCH_CONCURRENCY` explicitly. `v2-run.cjs` exercises process failures, and `v2-full-smoke.cjs` boots the real API against PostgreSQL. See [the Kafka guide](../../docs/obf-v2-kafka.md). The default combined-replica mode below is retained for comparison with the immutable previous OBF build.

This harness distinguishes upstream bot acknowledgement failures from delayed bot replies and slow WebSocket readers. It launches three separate Node processes running the real OBF HTTP controllers, conversation service, JWT authorization, activity store, publisher and WebSocket gateway, sharing a dedicated Redis.

Bot lookup and credential lookup use fixtures. PostgreSQL, S3, production ingress and any real bot logic are outside this harness. HTTP and bot listeners bind to loopback; run on a trusted isolated host because the current gateway listens on all interfaces. Test JWT secrets are generated per run and passed to children through their environment. No production credentials are needed.

The emulator replies the way a Bot Framework compatible bot client does, using the standard callback route: `POST {serviceUrl}/v3/conversations/{conversationId}/activities/{replyToId}`. It sends `Hello from George!`, preserving conversation, sender, recipient and correlation. It independently controls HTTP acknowledgement delay, callback delay, status, connection reset, no-reply behavior and response padding. Settings are snapshotted for each received activity. Its callback origins are restricted to the three fixture instances.

## Running

Use a dedicated disposable Redis, never the production Redis. Example:

```bash
docker run -d --name obf-resilience-redis -p 127.0.0.1:26379:6379 redis:7-alpine redis-server --save '' --appendonly no
npm ci
npm run build
export OBF_TEST_REDIS_URI=redis://127.0.0.1:26379
node load-tests/resilience/run.cjs /tmp/obf-delays delays
node load-tests/resilience/run.cjs /tmp/obf-upstream upstream-recovery
node load-tests/resilience/run.cjs /tmp/obf-readers slow-readers
node load-tests/resilience/run.cjs /tmp/obf-replacements replace
node load-tests/resilience/run.cjs /tmp/obf-failover failover
TEST_CONNECTIONS=1200 TEST_DURATION_SECONDS=120 node load-tests/resilience/run.cjs /tmp/obf-linger linger
node load-tests/resilience/analyze.cjs /tmp/obf-delays /tmp/obf-upstream /tmp/obf-readers
docker stop obf-resilience-redis
```

Use a new output directory for each run. Stop the test Redis when finished; only remove its container if no further replay inspection is needed. The harness stops its emulator and replicas, including a forced-kill fallback. Redis history expires; activity-counter keys have a 24-hour TTL. The harness does not flush Redis.

`OBF_TEST_DIST` can select an immutable baseline build directory. It must reside where Node can resolve this project's dependencies. The baseline must be built before editing runtime source. `TEST_ACK_MS` and `TEST_REPLY_MS` control the emulator in `linger` mode. Existing JMeter churn tests remain separate and unchanged.

## Workloads and interpretation

| Mode | Workload |
| --- | --- |
| `delays` | 12 persistent sockets, seven cases: immediate; ACK 4.5s; ACK 5.5s; reply 5.5s; both 5.5s; bot 500 without reply; connection reset without reply |
| `upstream-recovery` | 600 sockets, fixed 50 messages/s: 10s healthy, 15s ACK delayed 5.5s, 10s healthy; outstanding requests drain between stages |
| `linger` | Configurable persistent socket count, fixed 50 messages/s for a configured duration; defaults 600 sockets/60s; ten-second idle observation afterward |
| `slow-readers` | 20 sockets, eight TCP readers paused, 100 messages/s for 30s with 64KiB reply padding; then healthy-reader recovery check |
| `replace` | Open the same conversation 80 times on one replica; observe real transports versus reported load |
| `failover` | 90 sockets, kill one replica, send 30 messages for its disconnected conversations through a survivor, reconnect to the two survivors with their received watermarks |

Connections are assigned directly across instances by the harness. This validates cross-instance delivery, not a load-balancer algorithm. User POSTs deliberately go to a different replica from their WebSocket. The failover harness explicitly selects surviving instances; it does not test automatic ingress failover.

Each trace records client POST start/result, OBF upstream dispatch start/result/error, bot receipt/acknowledgement attempt/callback, and client receipt. Correlation is carried in test activity `channelData.emulation.trace`. `summary.json` reports HTTP outcomes independently of WebSocket replies. Replies received after a failed POST are counted explicitly. Slow readers intentionally receive no messages during their paused phase; compare healthy readers separately (1,800 expected replies).

`metrics.ndjson` samples actual `wss.clients`, mapped conversations, reported load, buffered bytes, RSS, heap, event-loop delay and (in the instrumented runner) in-flight bot requests and outbound HTTP sockets. Event-loop monitoring uses 20ms resolution; its p99 includes that sampling interval. `resources.json` contains per-instance summaries. Peaks summed across instances need not be simultaneous. Missing older instrumentation is reported as null.

The runner records observations, not universal pass/fail SLOs. Unit/integration assertions live under `src/features/directline`. Inspect failed stages and expected fault outcomes before judging a run.
