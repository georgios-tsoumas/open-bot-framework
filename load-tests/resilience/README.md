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

## Experimental learned equilibrium comparison

Recovery retains demonstrated healthy throughput even when the configured allowance is underused. Normal active samples train a 60-second moving average; sparse quiet traffic and restricted recovery traffic cannot erase it. Admission backlog relative to completed throughput sizes restoration steps from 10–40%, capped at the healthy reference. Each increase requires completed work admitted after the previous increase. Recovery is confirmed by successful work at the restored rate; exploration above that reference uses smaller 1–5% demand-driven steps. Denied acquisition attempts are never interpreted as an incoming requests-per-second measurement.

`equilibrium-comparison.cjs` compares immutable baseline and candidate builds against local HTTP emulators. The candidate uses the default equilibrium strategy; the baseline explicitly selects the legacy errors strategy. The experimental flag is no longer required. Use a fresh isolated Redis prefix/model for each comparison. Production models upgrade in place as described in [equilibrium delivery](../../docs/equilibrium-delivery.md).

The candidate learns a reply-delay baseline with a 120-second half-life and recent delay with a 20-second half-life. Delay corrections are bounded around the capacity estimate; reductions move at most 2% per observation horizon. Healthy demonstrated throughput uses a 60-second half-life; quiet demand and restricted recovery traffic do not overwrite that reference. Errors cause stronger fallback; recovery requires fresh completed replies. A confirmed total outage retains the 10 msg/s shared allowance, rejects requests that cannot immediately obtain admission, and does not wait in a retry queue for recovery. Already acknowledged requests can still time out waiting for a bot reply; an HTTP success cannot be retroactively changed.

Run with Node 24, a dedicated local test Redis, and a loopback development Kafka broker. Build both revisions separately before the comparison, with dependencies resolvable from each build directory. Output must be outside the checkout:

```bash
export OBF_TEST_REDIS_URI=redis://127.0.0.1:16413
export OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092
export FLEET_NODE_RPS=1.75
OBF_TEST_DIST=/tmp/obf-baseline/dist node load-tests/resilience/equilibrium-comparison.cjs baseline lose-three /tmp/obf-comparison
OBF_TEST_DIST=/tmp/obf-candidate/dist node load-tests/resilience/equilibrium-comparison.cjs candidate lose-three /tmp/obf-comparison
```

Cases: `mean-drift` (8→10→8 seconds with occasional 200 ms replies), `lose-two`, `lose-three`, `upstream-silent`, `upstream-502`, `permanent-silent`, `partial-bursts`, and `fast-to-llm` (50 ms becomes 5–20 seconds). The replica-loss cases start 12 actual local HTTP child processes, terminate two or three at 60 seconds, and restore them at 120 seconds. Their configured capacity is an experimental parameter, not a measured production bot limit. Other cases inject missing callbacks or HTTP failures without calling a paid API.

`low-demand` separately checks whether quiet traffic erases learned capacity. It warms up for 90 seconds with 400 closed-loop users and legitimate 20-second replies, admits one user with a 60-second minimum interval between sends for six minutes, then restores demand for 90 seconds. Each phase is recorded; compare the allowance and learned healthy average after warmup traffic drains, not just achieved traffic. The sparse phase must contain six new sends with no reply or POST failures. Low observed demand is not evidence of low bot capacity.

`fresh-demand.cjs /tmp/obf-fresh-demand` uses a new Redis prefix/model and the unchanged experimental controller with its default 10 msg/s initial allowance. It schedules **five total requests** at 0, 24, 48, 72 and 96 seconds, each with a 10–12-second reply. From 120–300 seconds, slow-flow arrivals ramp linearly from 5/120 requests/s to 50 requests/s, with 6–20-second replies. Twelve additional fast-flow arrivals (200–300 ms replies) are scattered through 120–180 seconds. At the emulator, failure probability increases from 0% at 180 seconds to 50% at 240 and 100% at 300, then stays at 100%, including the drain. Failures are a deterministic approximately equal mixture of HTTP 502s and acknowledged requests with no callback. Arrival rate remains 50/s from 300–420 seconds. Retries are separately observable and are not new offered demand.

This is an open-loop workload: 10,520 new requests are scheduled independently of completion, each in its own conversation. Each request opens a real gateway WebSocket and waits for the correlated reply or the reply deadline. The harness records scheduled versus actual arrival time, POST outcomes, callbacks, client replies and model snapshots. The local gateway permits 6,000 sockets solely for this fixture. A generator limit aborts visibly instead of silently lowering the offered rate. Validate the schedule with `node --test load-tests/resilience/fresh-demand-profile.test.cjs`. This scenario measures whether cold learning and convergence meet expectations; it does not change the controller to manufacture a passing result.

Inspect `case.json`, `summary.json`, and the trace's `snapshots`, `events`, and `exchanges`. Report bot attempts, bot callbacks, client POST failures, missing replies, and recovery timing separately. Allowance is not guaranteed throughput: demand, worker capacity, retries, and `Retry-After` can reduce actual sends. The emulator's hidden upstream failures are observable only when they produce an HTTP failure or missing reply; a normal fallback reply cannot be identified as a semantic failure from timings alone.
