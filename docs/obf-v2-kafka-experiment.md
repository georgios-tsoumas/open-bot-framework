# OBF 2.0 Kafka experiment — 4 December 2026

BullMQ has been replaced locally with KafkaJS 2.2.4 in `codex/obf-v2-kafka` on helvia-private. Package version is 2.0.0. Nothing was pushed or deployed to production. [Configuration and architecture](obf-v2-kafka.md).

## Result

The final Kafka run completed **3,000/3,000 acknowledged sends and replies** at 50 messages/second with **600 open WebSockets** and a **4,500 ms bot acknowledgement delay**. POST p95 was **4,607 ms**. All three OBF processes together used **6 Redis TCP connections** and 7 Kafka TCP connections at their observed peaks. The gateway had no queued socket bytes in this run.

The change is more than swapping a broker: Kafka partitions assign work to consumers, while a bounded scheduler serializes each conversation and allows different conversations in the same partition to execute concurrently. This removes the earlier requirement for thousands of serial BullMQ queues and Redis connections. Recovery offsets advance only through a contiguous prefix of completed records. Redis conversation ownership and attempt receipts protect handover and ambiguous bot calls.

## Matched load comparison

All runs used the same dedicated host, emulated bot, persistent test Redis with AOF `always`, 600 open sockets, and 3,000 messages over 60 seconds. The original build used three integrated API/gateway replicas. V2 used one API, one worker and one gateway. Bot HTTP timeout was 5 seconds; V2's total send deadline was 15 seconds. The original baseline is the immutable build from `188b8fc6c5b2c2979d299121ce9e43789da6fdac`.

| Implementation | Immediate ACK: successful POSTs | Immediate ACK: POST p95 | 4.5-second ACK: successful POSTs | 4.5-second ACK: POST p95 |
| --- | ---: | ---: | ---: | ---: |
| Original OBF | 3,000 / 3,000 | 19 ms | 3,000 / 3,000 | 4,515 ms |
| BullMQ, 32 serial queues | 3,000 / 3,000 | 131 ms | 99 / 3,000 | 15,048 ms |
| Kafka, 32 partitions, 256 concurrent conversations | 3,000 / 3,000 | 103 ms | 3,000 / 3,000 | 4,607 ms |

Kafka's final slow run delivered all replies with reply p95 83 ms and callback-to-socket p95 20 ms. The bot replied immediately but acknowledged its HTTP request after 4.5 seconds; these are intentionally separate measurements. Peak simultaneous bot requests was 229. Gateway/worker/API peak RSS was approximately 126/133/224 MiB. Redis connection counts were 2/2/2, and Kafka counts were 0/5/2; these exclude test-harness connections and broker memory.

Kafka removes the measured BullMQ bottleneck but adds latency relative to the original inline path: 84 ms at p95 for immediate acknowledgement and 92 ms for the delayed acknowledgement. This is a fixed-workload comparison, not a saturation ceiling.

Earlier BullMQ configuration-only experiments illustrate the cost of increasing serial queue count:

| BullMQ queues | Successful POSTs / 3,000 | Failed POSTs | POST p95 | Observed Redis clients |
| --- | ---: | ---: | ---: | ---: |
| 512 | 2,714 | 286 | 15,025 ms | 522 |
| 2,048 | 2,986 | 14 | 8,289 ms | 2,058 |
| 4,096 | 2,999 | 1 | 5,994 ms | approximately 4,106 |

Those Redis counts include test clients, whereas the Kafka count above measures service sockets directly. The 4,096-queue worker consumed approximately 1 GiB RSS and required a longer startup allowance. These results remain preserved separately; no BullMQ configuration was promoted.

## Slow sockets and recovery

With 20 sockets, eight deliberately stopped TCP readers, 64 KiB replies and 100 messages/second for 30 seconds, Kafka V2 returned **3,000 HTTP 200 responses** and delivered **all 1,800 replies addressed to the 12 healthy readers**. The gateway disconnected the eight stalled readers, leaving 12 sockets and **zero buffered bytes** at the end of the stage. Aggregate queued socket data peaked at approximately 24 MiB before eviction. All 12 follow-up recovery messages succeeded. The original OBF left all 20 sockets connected and approximately 36.5 MiB unsent at stage end.

In the slow-bot recovery experiment, 500 initial fast sends all succeeded. The next 750 requests used a 5.5-second bot ACK delay: all correctly returned HTTP 502 at POST p95 5,097 ms because the configured bot timeout is 5 seconds. Their independent immediate replies still arrived. After restoring fast ACKs, all 500 subsequent sends succeeded at POST p95 116 ms, without restarting OBF. Phases drained outstanding requests before changing bot behavior.

The combined trace analysis found zero malformed success bodies, zero successes before bot acknowledgement, zero incorrect BotError bodies and zero duplicate client replies. Close-code 1006 counts include the harness terminating clients during teardown; they are not service failure counts. One paused-reader reply became visible during teardown and is excluded from the 1,800 healthy-reader measurement.

## Contract and failure checks

The public contract remains HTTP 200 with exactly `{ "id": "..." }` after bot acknowledgement, and HTTP 502 `BotError` for bot errors, timeouts or unconfirmed attempts. Queue acceptance alone does not complete the POST. There is no public delivery-state field. Multipart activity submission uses the same acknowledgement semantics.

- **171 tests in 20 suites passed**, with real local Redis and Kafka integration enabled. TypeScript, targeted lint and the Nest build passed.
- Ordering checks cover multiple conversations sharing a single Kafka partition, bounded concurrent sends, FIFO within a conversation, contiguous offset commits, competing workers, and live consumer handover during an active send.
- **13 failure scenarios passed**: absent worker, producer restart, independent ACK/reply timing, timeout, bot 400/500/reset, duplicate/conflicting idempotency keys, worker death, admission limit, Redis restart, expiry and gateway replay.
- The extended SIGKILL experiment confirmed that a replacement worker did not resend an already-started bot call. The next message in that conversation waited for ownership to clear, then succeeded in order.
- The full application smoke test used real PostgreSQL, credential exchange, Direct Line JWTs, WebSockets, multipart activity submission and the real Microsoft DirectLineJS client. Final ACK test took 4,589 ms while its reply arrived after 67 ms. Bot failure returned the exact 502 body; SDK handling passed; callback errors were zero.
- A deliberately forced child-startup timeout exited promptly and exercised test-harness cleanup.

FIFO means Kafka log order for a conversation; bot callbacks are independently ordered by the reply path. Kafka replay does not repeat an ambiguous external HTTP attempt. This preserves an honest failed acknowledgement after a crash, rather than claiming success or silently duplicating the bot call.

## Scope and artifacts

Tests used the existing single development Kafka broker with unique disposable topics. They did **not** test multi-broker failover or production Kafka durability settings. Production replication, minimum in-sync replicas and Redis receipt persistence remain deployment configuration that must be validated before rollout. The shared development broker was not stopped or reconfigured.

Raw results are under `/home/azureuser/obf-resilience-results/`:

- `kafka-final-verified`, `kafka-healthy`, `kafka-readers`, `kafka-recovery`: manifests, summaries, traces, metrics and analysis.
- `kafka-comparison-analysis.ndjson`: consolidated contract checks and connection/resource measurements.
- `kafka-failures`, `kafka-worker-order`, `kafka-full-sdk-final`: fault and client integration evidence.
- `kafka-all-tests-final.log`, `kafka-build-final.log`, `kafka-lint-final.log`: final validation logs.
- `ack-compare-*` and `tuning-*`: original OBF and BullMQ comparisons, preserved unchanged.

The previous BullMQ source is archived at `/home/azureuser/obf-pre-kafka-source-20261204.tar.gz`. The Kafka source and evidence are archived separately as `obf-kafka-source-20261204.tar.gz` and `obf-kafka-results-20261204.tar.gz` under `/home/azureuser/`.
