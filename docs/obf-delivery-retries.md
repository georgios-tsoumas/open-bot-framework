# Ordered bot delivery retries

Kafka dispatch uses bounded at-least-once delivery. No bot-side deduplication is
required: duplicates are accepted in preference to losing a transiently failed
message. The original activity body, ID and Idempotency-Key are reused on retries;
that header is a hint, not an assumption that the bot honors it.

## Policy and configuration

| Setting | Code default | Meaning |
| --- | --- | --- |
| `BOT_DELIVERY_MAX_ATTEMPTS` | `4` | Total attempts including the first. `1` disables retries. |
| `BOT_DELIVERY_RETRY_BASE_MS` | `500` | First exponential-backoff ceiling. |
| `BOT_DELIVERY_RETRY_MAX_MS` | `5000` | Maximum exponential-backoff ceiling; must be >= base. |

Failed attempt n waits randomly between half and all of
`min(maxMs, baseMs * 2^(n-1))`. Defaults give 250-500 ms, 500-1000 ms, then
1000-2000 ms before attempts 2, 3 and 4. Every replica must use the same policy.

- Retry HTTP `429` and every `500-599` response, including `502`.
- Honor valid Retry-After seconds or HTTP dates on retryable responses as a minimum.
  A malformed/missing/past value uses ordinary backoff. The backoff cap never
  shortens Retry-After. `429`/`503` also retain the existing shared endpoint cooldown.
- Retry connection resets/refusals, timeouts, broken pipes, temporary DNS lookup
  failures and unreachable-network/host errors. A timeout may already have caused
  bot processing, so a retry can produce duplicate replies.
- Do not retry other HTTP statuses, permanent DNS/TLS/configuration errors, or
  missing bot replies following a successful HTTP acknowledgement.

All attempts, queueing, admission and backoff share the **original** deadline:
`DISPATCH_SEND_TIMEOUT_MS` for a client send, bounded by `DISPATCH_MAX_AGE_MS`.
`BOT_HTTP_TIMEOUT_MS` applies to each attempt and is shortened to the remaining
budget. The default 15-second send budget does not guarantee room for four
5-second timeouts. Nothing is retried after expiry. An excessive Retry-After
therefore produces a failure instead of an early retry. Retries are enabled by
default; the optional adaptive controller remains opt-in.

## Ordering, recovery and backpressure

The head message keeps its conversation's scheduler lane and Redis ownership while
retrying. A later message in that conversation cannot overtake its attempts.
Other conversations can use the remaining slots. A retry re-enters endpoint and
adaptive admission; it does not bypass pacing. Waiting occupies a bounded worker
slot and does not create another Redis connection or timer service.

Attempt counts and next-attempt times live in expiring Redis receipts, so Kafka
replay or an internal bookkeeping retry cannot reset the retry budget. Interrupted
attempts consume a slot in the budget. Acknowledged/terminal activities are not
resent. The original bounded ownership lease remains: after an abrupt worker
crash it may expire after the request deadline, resulting in BotError rather than
a concurrent replacement send. This is bounded retry, not unlimited eventual delivery.
Redis must retain its receipts reliably, as for existing Kafka dispatch.

FIFO is the order of outbound HTTP attempts. If the bot continues processing a
timed-out call, OBF cannot force its internal side effects or callbacks into order.
On permanent failure or exhaustion the message gets a terminal failure, then the
next conversation message may proceed. This avoids indefinitely blocking a session.

Failed attempts inform adaptive feedback. Reply latency from retried activities is
excluded from learning because a reply cannot identify which duplicate attempt
produced it, even when replyToId is present. Retries still consume adaptive permits.

The Direct Line contract is unchanged: success waits for HTTP acknowledgement and
returns only `{ id }`; exhausted/permanent failures return `502 BotError`.
Successful input is echoed once to the retained activity stream, even after retries.
No external delivery-state fields, database migration or new infrastructure are added.
The explicit inline comparison mode bypasses Kafka and retains its previous behavior.

## Observability and rollout

`/health/load` reports `retryAttempts` (additional HTTP attempts since worker start)
and `retryingTasks` (conversation heads waiting in retry backoff). Metrics expose
`obf_bot_delivery_retries_total` and `obf_worker_retrying_tasks` alongside active
HTTP calls, rate waiting and overload responses. Bot message bodies/secrets are not logged.

Deploy the worker code consistently across replicas; old workers do not understand
the retrying receipt state and will treat it as uncertain. Drain old dispatch work
and replace the worker stack together when rolling out; no receipt/schema migration
is required. API and gateway wire contracts are unchanged.

Validation uses the isolated HTTP bot emulator with real Kafka and Redis. It covers
5xx recovery/exhaustion, Retry-After dates/seconds, network reset/timeouts, permanent
4xx, original deadlines, persisted retry schedules, and same-conversation ordering.
