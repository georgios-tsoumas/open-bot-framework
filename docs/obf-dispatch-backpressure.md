# Bot dispatch backpressure

OBF can bound the rate at which it sends activities to a bot without changing that
bot or the Direct Line wire contract. A successful POST still waits for the bot's
HTTP acknowledgement and returns only `{ id }`. Bot failures and expired queued
requests still use `502 BotError`; queue admission is not a successful delivery.

## Configuration

| Variable | Code default | Meaning |
| --- | --- | --- |
| `BOT_DISPATCH_RATE_PER_SECOND` | `0` | Aggregate requests/second **per endpoint**, across all worker replicas. `0` disables the static cap. |
| `BOT_DISPATCH_BURST` | `1` | Shared token-bucket capacity per endpoint. Use `1` for smooth pacing. |
| `BOT_DISPATCH_BACKOFF_MS` | `1000` | Minimum shared pause after a bot HTTP `429` or `503`. |
| `DISPATCH_ACK_POLL_MS` | `100` | API receipt-poll fallback interval if a completion notification is missed. |

All workers in an environment must share `DISPATCH_PREFIX` and the rate/burst/backoff
configuration. Increasing replica count does **not** multiply the configured rate.
Each distinct normalized endpoint URL has its own budget. Host case, default ports
and fragments are normalized; paths and query strings remain significant. OBF does
not infer that different endpoint URLs share a downstream pool.

The rate limit is opt-in to avoid silently choosing a production capacity during an
upgrade. A controlled-test configuration is:

```dotenv
BOT_DISPATCH_RATE_PER_SECOND=10
BOT_DISPATCH_BURST=1
BOT_DISPATCH_BACKOFF_MS=1000
DISPATCH_ACK_POLL_MS=100
```

This example is **10 requests/second total per endpoint**, not per pod or worker.
It is a test setting, not a measured safe production rate. For a sustained target
of 3,000 messages/minute, the aggregate rate would need to support at least 50/s;
whether the downstream can sustain that still requires measurement.

The existing `DISPATCH_CONCURRENCY` bounds local scheduled tasks and outstanding
HTTP calls. A fast bot ACK can release that slot before the bot finishes processing,
so concurrency alone cannot bound the bot's unfinished work. The new rate budget
controls admissions over time independently of ACK speed. It does not measure work
that the bot continues after acknowledging or replying.

## Delivery and overload behavior

The worker obtains a permit before claiming an HTTP attempt. Token updates use one
atomic Redis script and Redis server time, shared by every worker. Redis uncertainty
fails closed; it never grants an unconfirmed permit. This uses the existing Redis
command connection and introduces no Redis job queue.

While waiting, the task keeps its existing per-conversation owner and FIFO position.
It remains bounded by the original send deadline, scheduler buffer and shared pending
limit. Waiting is interruptible on shutdown/rebalance. Expired activities are not
sent later. There is no automatic extension of the Direct Line request deadline.
Rate waiting occupies a bounded scheduler slot; `rateLimitedTasks` distinguishes it
from active bot HTTP calls. There is no strict fairness guarantee between different
conversations or endpoints when all local scheduler slots are occupied.

Bot `429` and `503` responses update a shared endpoint cooldown. `Retry-After` accepts
seconds or an HTTP date and can extend the configured minimum pause. Concurrent
feedback can extend, but cannot shorten, an existing pause. A later successful
response does not erase another request's overload feedback. With the rate cap
enabled, tokens refill only after the cooldown; waiting does not accumulate a burst.

Bot delivery now retries `429`, all `5xx`, and transient connection/reset/timeout
failures with exponential backoff and equal jitter. See [ordered delivery retries](obf-delivery-retries.md)
for the attempt budget, deadline and duplicate-delivery policy. Every retry goes
through the same endpoint cooldown and static/adaptive admission as a first send.
Permanent failures or exhausted retries still return the existing `502 BotError`.
Calls already dispatched cannot be recalled.

## Faster completion acknowledgements

The worker atomically saves the terminal Redis receipt, releases pending capacity
and publishes the activity ID to a dispatch completion channel. API instances reuse
their existing Redis subscription connection to wake receipt readers. The durable
receipt is authoritative: a notification alone can never acknowledge an activity.

Waiter registration always triggers a receipt read. Notifications arriving during a
read cause another read instead of being lost between reading and sleeping. Polling
covers completion before registration, reconnects and missed notifications. No new
Redis connection per request, worker or conversation is created by this feature.

## Observability and deployment

The worker section of `/health/load` adds `rateLimitedTasks`, `endpointRatePerSecond`,
`endpointBurst` and `overloadResponses`. `/health/metrics` exposes:

- `obf_worker_rate_limited_tasks`
- `obf_bot_endpoint_rate_per_second`
- `obf_bot_endpoint_burst`
- `obf_bot_overload_responses_total`

Rate and burst are shared configuration values: use `max`, not `sum`, across pods.
Rate-waiting tasks are downstream backpressure; scaling OBF does not increase their
shared budget or the bot's capacity. Existing pod utilization includes scheduled
tasks, including these waits, so inspect this metric before treating utilization
as evidence that more OBF replicas will improve throughput.

There are no database migrations or public API changes. New keys are temporary
Redis bucket/cooldown state under `DISPATCH_PREFIX`. Stop/drain old workers before
relying on a newly enabled rate cap: old binaries do not participate in it. Deploy
consistent settings to all workers. Notification-compatible API and worker versions
can be mixed during a rolling upgrade because polling remains the fallback.

## Isolated verification

```bash
npm run build
OBF_TEST_REDIS_URI=redis://127.0.0.1:16379 \
OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092 \
npx jest --runInBand src/features/dispatch

OBF_TEST_REDIS_URI=redis://127.0.0.1:16379 \
OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092 \
node load-tests/resilience/dispatch-backpressure.cjs /tmp/obf-backpressure
```

The benchmark runs the real OBF HTTP controllers, worker and gateway with fixture
bot/credential lookup, local Redis/Kafka and a controlled callback endpoint. It uses
two independent worker processes, checks ACK timing and per-conversation delivery
order, and records the effect of a 10/s shared budget on 50 clients. Its two-second
unfinished-work counter is an explicit simulation, not a measurement of hbf-bot.
The polling comparison disables notification subscription only in the test fixture;
it is a comparison of receipt-wakeup strategies, not an old-revision benchmark.

The harness creates and deletes only unique test topics and dispatch-prefixed Redis
keys. It never starts, reconfigures or calls hbf-bot and needs no production secrets.
