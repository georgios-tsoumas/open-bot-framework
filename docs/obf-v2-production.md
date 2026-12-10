# OBF 2.0 deployment and initial production settings

Target: **3,000 messages/minute (50/second)**. A local benchmark passed at this rate with 600 WebSockets and a 4.5-second bot acknowledgement delay (see [Kafka dispatch](obf-v2-kafka.md#why-kafka-instead-of-per-partition-queues)). These are starting settings to validate in your environment, not a measured production saturation limit. They were measured with an emulated bot and a single-broker Kafka, not a real bot or a multi-broker production cluster.

## Compatibility and upgrade

There are no new SQL migrations or entity changes in this release. Existing bot/site credentials and conversation storage formats remain usable. Direct Line success still waits for the bot HTTP acknowledgement and returns only the activity ID. Bot errors/timeouts now correctly return 502 BotError instead of the earlier OBF 400. Clients that special-cased the old incorrect 400 need to accept 502.

The production image now starts all three roles together in one container. Keep one complete stack per pod and use npm run start:prod (the Docker default invokes its launcher directly). Kafka is required by API/worker startup. The individual role commands below are internal/diagnostic entry points, not separate deployments:

| Role | Command | HTTP readiness port | Public traffic |
| --- | --- | --- | --- |
| API | node dist/src/main.js | 1986 | REST and bot callbacks |
| Worker | node dist/src/main-worker.js | 1988 | None |
| Gateway | node dist/src/main-gateway.js | 1987 | WebSockets on 1992 |

Use the API port for combined /health/live, /health/ready, /health/load and /health/metrics. Capacity-aware load balancers should use /health/admission; /health/load now remains HTTP 200 for metrics collection even when full. Keep the existing public REST and WebSocket URLs by updating their backend routing. Keep JWT_SECRET and REDIS_URI consistent across all roles. The API also retains the existing PostgreSQL, storage and admin settings.

The checked-in docker-compose.yml runs one application container containing all three roles against existing Kafka. Remove any old command override that launches only the API and update the probes and autoscaling integration as described in the [stack deployment guide](obf-stack-deployment.md). Building and publishing the image does not configure the autoscaler or probes.

At cutover, stop admission to the old dispatch path and drain its active sends before starting the new path for the same conversations. Existing sockets may reconnect and replay through the new gateways. Do not mix old inline dispatch and new queued dispatch for a conversation and claim their sends are ordered together. No Redis flush is required. Rollback similarly requires draining/stopping Kafka workers first.

## Replica layout

For three available application instances, run one complete-stack container per pod. Each supervisor starts one API, one worker and one gateway process, so three pods provide three replicas of every role. All roles always scale together. Keep the existing REST and WebSocket ports routed to these pods.

Start with **256 concurrent bot calls per worker**. At 50/second and 4.5 seconds per call, expected steady-state occupancy is approximately 225 calls across the service. Three workers provide a 768-call configured ceiling; losing one leaves 512. This is a concurrency allowance, not a throughput guarantee or a promise to the bot that bursts will be safe. Each conversation still has only one active send. The tested performance run used one worker; multi-worker ordering tests passed, but three-replica production failover capacity has not been measured.

Do not split exactly three single-process replicas into one API, one worker and one gateway in production: losing any role would interrupt service. If the existing instance resource limits cannot accommodate all three processes and the supervisor, adjust the complete-stack pod budget before rollout.

## Environment profile

The root [.env.example](../.env.example) lists every setting with local defaults and placeholder secrets. Replace the placeholders with real values from your secret store.

| Variable | Recommended starting value | Reason |
| --- | --- | --- |
| KAFKA_BROKERS | Existing cluster's reachable bootstrap addresses | Every advertised broker address must also be reachable |
| KAFKA_DISPATCH_TOPIC | obf-prod-v2-dispatch | Dedicated existing topic; use a separate topic per environment, such as obf-dev-v2-dispatch |
| KAFKA_DISPATCH_GROUP | obf-prod-v2-dispatch-workers | Same group on all workers; separate by environment |
| KAFKA_DISPATCH_PARTITIONS | 32 | Tested; parallelism within a partition does not require more partitions |
| KAFKA_SECURITY_PROTOCOL | Match existing cluster; SASL_SSL if supported | Do not invent credentials or enable a different broker protocol |
| KAFKA_CLIENT_ID | obf-prod-dispatch | Operator identification |
| KAFKA_SESSION_TIMEOUT_MS | 10000 | Tested consumer setting; broker must permit it |
| KAFKA_FETCH_WAIT_MS | 1000 | Tested maximum fetch wait, not a forced delay per message |
| DISPATCH_PREFIX | obf-prod-v2-kafka | Separate Redis coordination namespace for this environment |
| DISPATCH_CONCURRENCY | 256 per worker | Tested with 4.5-second ACK at target rate |
| DISPATCH_BUFFER_SIZE | 1024 per worker | Bounds scheduled work and each partition's uncommitted window |
| DISPATCH_MAX_PENDING | 4096 globally | Tested admission bound; each API also limits its waiting requests |
| DISPATCH_SEND_TIMEOUT_MS | 15000 | Total API waiting budget, including queue time |
| BOT_HTTP_TIMEOUT_MS | 5000 | Tested bot ACK timeout; a slower ACK correctly produces 502 |
| DISPATCH_MAX_AGE_MS | 60000 | Internal maximum age; HTTP-originated sends use their earlier deadline |
| DISPATCH_RETENTION_SECONDS | 3600 initially | One-hour deduplication/receipt window; avoid retaining full payloads for a day by accident |
| MAX_WS_CONNECTIONS | 600 per gateway initially, if 600 total sockets is the target | A single gateway held 600 in the local test; message rate alone cannot predict concurrent sockets |

The one-hour receipt setting is a sizing recommendation, **different from the tested/default 86400 seconds**. At 50 messages/second it retains approximately 180,000 dispatch receipts, versus 4.32 million over 24 hours. Receipts include activity data, with additional status and attempt keys. The admission limit does not cap retained receipt memory. Measure Redis bytes per completed message with representative payloads before fixing its memory budget. After the retention window, an idempotency key is no longer guaranteed to deduplicate a new submission.

If clients need 24-hour deduplication, retain 86400 and provision Redis for that footprint. Kafka replay without a corresponding Redis receipt fails closed; retained Kafka records do not substitute for missing receipts.

Start with the tested socket bounds:

```dotenv
WS_MAX_BUFFERED_BYTES=4194304
WS_MAX_TOTAL_BUFFERED_BYTES=67108864
WS_MAX_REPLAY_QUEUE_BYTES=1048576
WS_REPLAY_PAGE_SIZE=128
WS_REPLAY_TIMEOUT_MS=30000
WS_HEARTBEAT_MS=30000
WS_CLOSE_TIMEOUT_MS=1000
WS_SEND_TIMEOUT_MS=10000
WS_MAX_INBOUND_BYTES=65536
```

These are queued-data bounds, not process RSS limits. The measured gateway peaked around 163 MiB in the large-reply slow-reader test; actual client payloads, reconnect bursts and TLS can change that. Set application/container memory with headroom and measure it in a staging environment. Proxy request timeouts must exceed the 15-second send budget; use 30 seconds initially. WebSocket idle timeouts should exceed the 30-second heartbeat interval; 90 seconds is a starting point.

## Existing Kafka and Redis configuration

Provision the topic explicitly, without changing shared broker configuration. If the existing Kafka cluster has at least three brokers, use replication factor 3 and min.insync.replicas=2. The producer already uses acks=all and idempotent writes. Keep cleanup.policy=delete: compaction would discard intermediate messages with the same conversation key. Start with retention.ms=3600000 for the one-hour receipt profile and size disk for payload volume and replication. Do not increase partition count under live conversations; drain and migrate to a new topic/prefix instead. [Kafka topic configuration](https://kafka.apache.org/36/generated/topic_config.html).

Redis must use noeviction and retain coordination receipts reliably. The local tests used AOF with appendfsync=always; retain that policy where supported and validate disk latency. Moving to everysec trades durability for speed and can lose about one second of writes after a crash. Persistence alone does not establish failover consistency; validate the existing Redis failover behavior before claiming duplicate protection through a Redis primary failure. Do not change a shared Redis server's policy without checking its other workloads. [Redis persistence](https://redis.io/docs/latest/management/persistence/).

## Pre-production acceptance

Run the existing emulator tests first, then your real bot flow at 50 messages/second. Confirm per-conversation order, acknowledgement latency, failed sends, oldest pending request age, Kafka lag, gateway evictions/buffer bytes, Redis memory and all process RSS. Exercise losing a worker and a gateway at that offered rate before calling the production topology validated. The local benchmarks cover emulated bots, not a real bot or a multi-broker failover.
