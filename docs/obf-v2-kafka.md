# OBF 2.0: Kafka dispatch, ordered conversations and separate gateways

Kafka replaces BullMQ for outbound bot dispatch. Version remains 2.0.0. The API, worker and WebSocket gateway remain separate Nest processes, supervised together in one container by npm run start:prod. Existing Redis activity streams and PubSub deliver bot replies and reconnect replay; Redis also holds bounded dispatch admission, attempt receipts and conversation ownership. There is no Redis connection per Kafka partition.

```text
Client POST -> API -> Kafka (key = conversationId) -> worker -> bot HTTP
                 <- persisted acknowledgement receipt <- bot HTTP acknowledgement
Bot callback -> API -> retained Redis stream + PubSub -> gateway -> client WebSocket
```

## Direct Line contract

Activity POSTs wait for the bot HTTP acknowledgement. Success is HTTP 200 with exactly `{ "id": "..." }`. Bot errors, timeouts and unconfirmed delivery return HTTP 502 with `{ "error": { "code": "BotError", "message": "Failed to send activity: bot returned an error" } }`. Multipart activity submission uses the same acknowledgement semantics. Queue admission alone never produces a successful POST. No public delivery-state field or status endpoint is added.

Replies and acknowledgements remain independent: an early callback does not complete the POST, and a delayed callback does not hold a successfully acknowledged POST open.

## Ordering and parallelism

Kafka routes a conversation's records to the same partition. A consumer group assigns each partition to one consumer. Within that worker, a bounded scheduler maintains a FIFO lane per conversation. Only the head of each conversation's lane can occupy a bot-call slot; different conversations can run concurrently even if they share a Kafka partition.

The worker can fetch ahead without committing ahead. Automatic offset commits are disabled. The recovery offset advances only through a contiguous prefix of completed records, so a fast conversation cannot cause an earlier unfinished record to be skipped on restart. Pending work and uncommitted windows are bounded. Group reassignment invalidates queued work from the previous assignment; Kafka replays uncommitted records.

A Redis ownership token guards each conversation across processes, including handover between consumers. Ownership is released only by its holder and has a bounded lease extending beyond the send deadline. A replacement worker cannot simply overlap a still-owned conversation. Durable attempt counts and retry schedules bound at-least-once redelivery; acknowledged and terminal receipts are not resent. A replayed interrupted attempt can be retried if ownership is available and its budget/deadline permit. The bounded ownership lease can outlast the remaining request deadline after an abrupt worker crash, in which case recovery reports failure instead of overlapping the old owner. See [ordered delivery retries](obf-delivery-retries.md).

FIFO refers to the conversation's Kafka log order. It does not impose a new ordering on bot callbacks, which are a separate stream. An HTTP timeout cannot establish whether the bot's own background processing finished; the worker does not claim exactly-once execution inside an external bot.

Partition count and worker concurrency are separate controls. The default is **32 Kafka partitions and 256 concurrent bot calls per worker process**. Additional workers share the consumer group; each has its own configured bot-call budget. The maximum number of workers owning partitions is bounded by the partition count. A single busy conversation remains serial.

The configured topic, group and partition count are pinned to `DISPATCH_PREFIX` in Redis. Startup rejects inconsistent topology, and the producer refuses to remap keys if Kafka metadata reports a changed partition count. Drain and migrate to a new topic/prefix deliberately rather than increasing partitions underneath active conversations.

## Configuration

See the [environment example](../.env.example) and [production profile for 3,000 messages/minute](obf-v2-production.md).

| Setting | Default / requirement |
| --- | --- |
| `KAFKA_BROKERS` | Required comma-separated brokers |
| `KAFKA_DISPATCH_TOPIC` | Required existing topic |
| `KAFKA_DISPATCH_GROUP` | `<topic>-workers`, shared by all workers |
| `KAFKA_DISPATCH_PARTITIONS` | 32; must match the topic |
| `KAFKA_CLIENT_ID` | `obf-dispatch` |
| `KAFKA_SECURITY_PROTOCOL` | `PLAINTEXT`; also `SSL`, `SASL_SSL`, `SASL_PLAINTEXT` |
| `KAFKA_SASL_MECHANISM` | `plain`; also `scram-sha-256`, `scram-sha-512` |
| `KAFKA_SASL_USERNAME`, `KAFKA_SASL_PASSWORD` | Required for SASL; use deployment secrets |
| `KAFKA_SESSION_TIMEOUT_MS` | 10000 |
| `KAFKA_FETCH_WAIT_MS` | 1000 |
| `DISPATCH_PREFIX` | `obf-v2-kafka`; use a new prefix when migrating from BullMQ |
| `DISPATCH_CONCURRENCY` | 256 bot calls per worker process |
| `DISPATCH_BUFFER_SIZE` | 1024 pending worker tasks; never below concurrency; also bounds each partition's uncommitted window |
| `DISPATCH_MAX_PENDING` | 4096 admitted sends globally; each API also bounds its waiting requests |
| `DISPATCH_SEND_TIMEOUT_MS` | 15000, includes queue time |
| `BOT_HTTP_TIMEOUT_MS` | 5000 per attempt; bounded further by the remaining send deadline |
| `BOT_DELIVERY_MAX_ATTEMPTS` | 4 total attempts, including the first; 1 disables retries |
| `BOT_DELIVERY_RETRY_BASE_MS` | 500 initial exponential-backoff ceiling; equal jitter waits 50-100% |
| `BOT_DELIVERY_RETRY_MAX_MS` | 5000 backoff ceiling; never shortens a valid Retry-After |
| `DISPATCH_MAX_AGE_MS` | 60000 for internal queued work |
| `DISPATCH_RETENTION_SECONDS` | 86400 for receipts and attempt markers |

All roles need the same Redis and JWT settings. API and workers need Kafka settings; the standalone gateway remains Redis-only. The API additionally needs the existing PostgreSQL, storage and public URL configuration. Readiness includes dispatch transport state for API/worker roles. Kafka topic creation is explicit, never an automatic production side effect of starting OBF.

The producer uses idempotent Kafka writes with all in-sync replicas acknowledging. Replication, minimum in-sync replicas, retention and broker disk policy belong to topic/cluster provisioning. The included tests use a single local broker; they do not demonstrate multi-broker failover. Redis must retain its receipts reliably (`noeviction` and suitable persistence); the worker fails closed if a retained Kafka record has lost its Redis receipt.

## Local startup

With a development broker at `localhost:19092` (the README has a Docker example), provision a dedicated local topic:

```bash
export KAFKA_BROKERS=localhost:19092
export KAFKA_DISPATCH_TOPIC=obf-local-v2-dispatch
export KAFKA_DISPATCH_PARTITIONS=32
export DISPATCH_PREFIX=obf-v2-kafka-local
export DISPATCH_CONCURRENCY=256
node scripts/provision-local-kafka.cjs
# Configure Redis, database, storage, JWT and public URLs too (see .env.example).
npm run build
npm run start:local
```

The provisioning helper accepts only loopback brokers and `obf-local-` topics. It does not alter an existing topic's partition count. Use your own provisioning process for other environments.

Production uses `npm run start:prod` to start all three roles together. Individual entry points `start:api`, `start:worker` and `start:gateway` remain for diagnostics; they are not the production deployment model. See the [stack deployment guide](obf-stack-deployment.md) for combined health and autoscaling. `DIRECTLINE_HOST` must point to the API reachable by the bot; `DIRECTLINE_SOCKET_URL` points to the gateway. `BOT_DISPATCH_MODE=inline` is retained only as an explicit inline comparison path. The default path is Kafka.

## Verification

The process-failure and full smoke tests expect a dedicated, disposable Redis and PostgreSQL. Never point them at shared or production services:

```bash
docker run -d --name obf-v2-redis-20261203 -p 127.0.0.1:26389:6379 redis:7-alpine \
  redis-server --appendonly yes --appendfsync always --maxmemory 512mb --maxmemory-policy noeviction
docker run -d --name obf-test-postgres -p 127.0.0.1:25439:5432 \
  -e POSTGRES_PASSWORD=obf-local-test-only -e POSTGRES_DB=obf_v2 postgres:16-alpine

export OBF_TEST_REDIS_URI=redis://127.0.0.1:26389
export OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092
npm run build
npm test -- --runInBand
TEST_V2=1 TEST_ACK_MS=4500 node load-tests/resilience/run.cjs /tmp/obf-kafka-slow linger
TEST_REDIS_CONTAINER=obf-v2-redis-20261203 node load-tests/resilience/v2-run.cjs /tmp/obf-kafka-failures
node load-tests/resilience/v2-full-smoke.cjs /tmp/obf-kafka-full
```

The tests create and delete only unique `obf-local-` topics on loopback brokers. The development broker is never stopped. Process-failure tests stop only their own workers/APIs and, when `TEST_REDIS_CONTAINER` names it, kill and restart the dedicated test Redis container. `v2-run.cjs` refuses any container name other than `obf-v2-redis-20261203`. `v2-full-smoke.cjs` boots the real API entry point against the test PostgreSQL above, creates bot credentials and a Web Chat site, exchanges real tokens and checks the bot acknowledgement separately from the reply. Set `OBF_TEST_DIRECTLINE_MODULE_DIR` to the installed `botframework-directlinejs` directory to include its client-level checks.

## Why Kafka instead of per-partition queues

An earlier OBF 2.0 prototype used BullMQ with 32 Redis-backed partitions, each processed with global concurrency one. Throughput then depends on how long the bot takes to acknowledge: at 50 messages/second and a 4.5-second acknowledgement, roughly 225 bot calls must be in flight to avoid a growing backlog, and 32 serial partitions cannot provide that. Conversations that hashed to the same partition also blocked each other. Raising the queue count helped only at a large cost in Redis connections (one per queue) and worker memory.

Kafka partitions only assign work to consumers. The per-conversation scheduler inside each worker provides the ordering, so different conversations in the same partition run concurrently up to `DISPATCH_CONCURRENCY`.

Local benchmark with 600 open WebSockets and 3,000 messages over 60 seconds (50/second), using an emulated bot, a dedicated Redis with AOF `appendfsync always`, a 5-second bot HTTP timeout and a 15-second send deadline:

| Implementation | Immediate ACK: successful POSTs | Immediate ACK: POST p95 | 4.5-second ACK: successful POSTs | 4.5-second ACK: POST p95 |
| --- | ---: | ---: | ---: | ---: |
| Pre-2.0 OBF, inline dispatch (three combined replicas) | 3,000 / 3,000 | 19 ms | 3,000 / 3,000 | 4,515 ms |
| BullMQ prototype, 32 serial partitions | 3,000 / 3,000 | 131 ms | 99 / 3,000 | 15,048 ms |
| Kafka, 32 partitions, 256 concurrent calls per worker | 3,000 / 3,000 | 103 ms | 3,000 / 3,000 | 4,607 ms |

In the Kafka slow-acknowledgement run all replies arrived (reply p95 83 ms, callback-to-socket p95 20 ms), peak simultaneous bot calls was 229, and peak RSS was roughly 126/133/224 MiB for gateway/worker/API. The three service processes together used 6 Redis and 7 Kafka TCP connections. Kafka adds latency compared with the old inline path (about 84 to 92 ms at p95), in exchange for durable, ordered, horizontally scalable dispatch. These are fixed-workload results, not saturation limits.

Other behaviour confirmed by the local harness:

- **Slow readers.** With 20 sockets, 8 of them with paused TCP readers, 64 KiB replies and 100 messages/second for 30 seconds, all 3,000 POSTs succeeded, all 1,800 replies for the 12 healthy readers arrived, and the gateway closed the 8 stalled sockets, ending with zero queued bytes. Pre-2.0 OBF kept all 20 sockets open with about 36.5 MiB unsent.
- **Slow-bot recovery.** A phase of bot acknowledgements slower than `BOT_HTTP_TIMEOUT_MS` returns `502 BotError` for those sends (their independent replies still arrive). Once the bot is fast again, sends succeed without restarting OBF.
- **Worker crash.** After `SIGKILL`, a replacement worker does not resend an already-started bot call; the next message in that conversation waits for ownership to clear and then succeeds in order.
