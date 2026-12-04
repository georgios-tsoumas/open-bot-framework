# OBF 2.0 acknowledgement restoration and comparison

> Historical BullMQ comparison. Its regression prompted the [Kafka replacement](obf-v2-kafka.md). The measurements below are preserved unchanged as the baseline for that subsequent experiment.

Measured on helvia-private across 3–4 December 2026, Europe/Athens. Local test services only; no production traffic, deployment or push.

The Direct Line send acknowledgement contract is restored. The comparison also exposes a substantial regression in the current 32-partition dispatch configuration. Socket backpressure protection works, but this configuration should not replace the previous OBF for slow bots.

## Restored contract

- A successful activity POST waits for the bot HTTP acknowledgement and returns HTTP 200 with only `{ "id": "..." }`.
- Bot HTTP errors, transport failures, timeouts and unconfirmed interrupted delivery return HTTP 502 with `{ "error": { "code": "BotError", "message": "Failed to send activity: bot returned an error" } }`. The production exception filter preserves this body.
- Replies remain independent: receiving a reply does not complete a pending POST; receiving a bot acknowledgement does not require waiting for a reply.
- `deliveryState` and the public delivery-status route are removed from the client contract. Receipts remain internal to dispatch and recovery.
- Multipart activity submission also returns HTTP 200 and the activity ID after acknowledgement.
- User echoes occur after acknowledgement. Typing remains a transient publication rather than a replayed activity.
- Queue deadlines and an atomic attempt claim prevent an expired, undispatched request from reaching the bot later. HTTP waiters are bounded; receipt checks are batched instead of creating a Redis poller per request.

Reference: [Microsoft Direct Line 3.0 send-activity contract](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-direct-line-3-0-send-activity?view=azure-bot-service-4.0).

The bot HTTP timeout is 5,000ms, matching the previous OBF. The total queued-send deadline is 15,000ms, including queue time. This is the local timeout configuration used for the experiment.

## Method

Previous OBF: immutable compiled baseline from `188b8fc6c5b2c2979d299121ce9e43789da6fdac`, with three integrated API/gateway processes. V2: one API, one worker and one gateway process, using 32 BullMQ partitions with global concurrency one per partition. Adding workers alone does not increase that global partition limit.

Both implementations ran sequentially on the same host, Node 22.23.2 and dedicated Redis 7.4.10, with AOF `appendfsync always`, `noeviction` and a 512MiB limit. They used the same emulator, payload shape, bot timeout and offered load. No concurrent benchmark was run. This compares the two three-process topologies; it is not a measured production capacity ceiling.

The load fixture uses real OBF HTTP controllers, JWT verification and Redis, with fixture credential/bot lookup. V2 gateway and worker use their actual Nest modules. A separate smoke test boots all actual entry points against PostgreSQL and performs real credential exchanges.

## Matched load results

Each lingering-socket run held 600 connections and submitted 3,000 messages over 60 seconds at 50 messages/second.

| Workload | Previous OBF | V2, 32 partitions |
| --- | --- | --- |
| Immediate bot acknowledgement: successful POSTs | 3,000 / 3,000 | 3,000 / 3,000 |
| Immediate acknowledgement: POST p95 | 19ms | 131ms |
| Immediate acknowledgement: reply p95 | 28ms | 110ms |
| 4.5s acknowledgement: successful POSTs | 3,000 / 3,000 | 99 / 3,000 |
| 4.5s acknowledgement: errors | 0 | 2,901 HTTP 502 |
| 4.5s acknowledgement: POST p95 | 4,515ms | 15,048ms |
| 4.5s acknowledgement: observed peak bot calls | 228 | 32 |
| 4.5s acknowledgement: callback-to-socket p95 | 14ms | 19ms |

V2's 600 sockets remained connected with zero sampled buffered backlog during the slow-bot run. Dispatch delay p95 reached 14,975ms. At 50 messages/second and 4.5 seconds per acknowledgement, approximately 225 concurrent calls are needed before allowing headroom. The configured 32-call maximum cannot sustain that rate. Partition collisions also serialize unrelated conversations: in the 12-message delay test, v2's POST p95 was 9,146ms for a 4,500ms acknowledgement, versus 4,530ms in the baseline.

The emulator deliberately sends its callback before acknowledging the incoming request. Consequently, 2,823 v2 replies arrived during the slow-bot run, including 2,724 whose POST later failed. These replies must not be counted as successful send acknowledgements. All observed HTTP 200 responses followed a recorded bot acknowledgement and contained exactly the ID field; all observed v2 HTTP 502 bodies matched `BotError`. No duplicate replies were found.

## Stalled readers

Twenty sockets, eight with TCP reads paused; 3,000 messages over 30 seconds at 100/second, with 64KiB bot replies.

| Measurement | Previous OBF | V2 |
| --- | --- | --- |
| Successful POSTs | 3,000 | 3,000 |
| Replies received by the twelve healthy clients | 1,800 | 1,800 |
| POST p95 | 23ms | 209ms |
| Healthy reply p95 | 36ms | 202ms |
| Connections remaining before harness cleanup | 20 | 12 |
| Unsent socket bytes at end of stalled-reader phase | 38,305,942 (~36.5MiB) | 0 |
| V2 gateway's peak sampled unsent bytes | — | 21,250,195 (~20.3MiB), subsequently drained |

The hardened gateway closes the eight stalled connections and protects healthy readers. This is a gateway backpressure benefit, not evidence that the BullMQ dispatch path is faster.

## Recovery without service restart

Both implementations retained their processes and 600 sockets through three phases: 500 fast-acknowledgement messages, 750 messages with a 5.5-second acknowledgement (beyond the common 5-second bot timeout), then 500 fast-acknowledgement messages. Each phase waited for its outstanding sends to settle before the next phase began.

Both delivered and acknowledged all 500 messages in the final healthy phase without a restart. POST p95 returned to 15ms for the baseline and 129ms for v2. During the slow phase the baseline returned 750 HTTP 400 errors at 5,010ms p95; v2 returned 750 standard HTTP 502 errors at 15,038ms p95. The queue drains and the service recovers, but it does not remove the dispatch-capacity limit.

## Validation and artifacts

- 165 tests in 19 suites passed, including real-Redis dispatch tests and the existing DirectLineJS replay test. TypeScript, build and changed-TypeScript lint checks passed.
- Thirteen process-level contract/failure scenarios passed: acknowledgement/reply independence, HTTP/transport failures, duplicate submission, bounded admission, worker crash, producer restart, Redis kill/restart, queued expiry and gateway replay.
- The full PostgreSQL/API smoke test returned an early reply at 66ms but held the successful POST until 4,581ms for a 4,500ms bot acknowledgement. The real DirectLineJS client received the activity ID on success and its normal `retry` result on HTTP 502. Multipart returned HTTP 200. No callback errors occurred.

Remote results: `/home/azureuser/obf-resilience-results/ack-compare-*`, `v2-ack-failures`, `v2-ack-full-sdk-rerun`, and `v2-ack-tests-final.log`. Each comparison directory has its manifest, trace, metrics, summary and analysis. `ack-comparison-analysis.ndjson` aggregates the analyses.

Redis reported zero evictions, rejected connections and error replies throughout the matched runs. The dedicated Redis/PostgreSQL test containers and test application processes were stopped after verification. The work remains uncommitted and unpushed on `codex/obf-v2-bullmq`; version remains 2.0.0.

An initial delay-stage summary ran before the final queued callback arrived. The full trace confirms all 12 replies; `analysis.json` includes a `settledSummary`. The harness now waits for those callbacks before summarizing. Stalled-reader phase counts use the measurement window, excluding bytes a paused client may flush during teardown.

Reproduce after building, with only the dedicated local Redis running:

```bash
export OBF_TEST_REDIS_URI=redis://127.0.0.1:26389
OBF_TEST_DIST=/home/azureuser/obf-resilience-results/baseline-build \
  node load-tests/resilience/run.cjs /tmp/old-healthy linger
TEST_V2=1 node load-tests/resilience/run.cjs /tmp/v2-healthy linger
# Add TEST_ACK_MS=4500 for the slow-ack run.
# Use the `delays`, `slow-readers` or `upstream-recovery` workload instead of `linger` for those cases.
```

The next dispatch change should allow independent conversations to progress concurrently within an explicit bot-call budget, while preserving ordering within each conversation. Retain the restored acknowledgement contract and gateway protection. Measure that change separately; the results above describe the current implementation without capacity tuning.
