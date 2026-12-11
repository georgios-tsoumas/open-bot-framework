# Legacy per-connection learning and elastic workers

The current default is `BOT_ADAPTIVE_STRATEGY=equilibrium`, enabled by `BOT_ADAPTIVE_ENABLED=true` alone. See [the default policy and upgrade procedure](equilibrium-delivery.md). The descriptions and tuning parameters below document the explicit legacy `errors` / `latency` strategies and earlier measurements; they are not the current default.

This opt-in experiment implements a two-input learned response surface: actual bot-reply delay and failed-delivery fraction determine an aggregate sending rate for each OBF bot connection. It does not change the bot or the Direct Line acknowledgement contract. `BOT_ADAPTIVE_ENABLED=false` and `DISPATCH_ELASTIC_ENABLED=false` preserve existing dispatch behaviour.

## Error-boundary discovery and learned operating surface

`BOT_ADAPTIVE_STRATEGY=errors` selects the legacy error-boundary controller.
`BOT_ADAPTIVE_STRATEGY=latency` preserves the previous 5% probing / early latency-retreat
algorithm for comparison and rollback. Adaptive delivery itself remains opt-in.

Setting only `BOT_ADAPTIVE_ENABLED=true` includes reply-pressure protection and
bounded recovery automatically. No other adaptive environment variables are
required. Defaults are 8 requests/s initially, 2-second observation windows,
15-second slow-reply grace, a 30-second actual-reply deadline and five minutes of
confidence in recently proven capacity. The guard preserves healthy capacity
through quiet periods, permits bounded probes from fresh replies without calling
pending work successful, and keeps completed learning from waiting behind an
unrelated slow LLM reply. See [recovery behavior and measurements](careful-adaptive-delivery.md).

The error-only discovery description below applies when
`BOT_ADAPTIVE_GUARD_ENABLED=false`. With the default guard, exploration and recovery
are at most 25%, further limited by extra outstanding-reply exposure, with at least two
healthy observation windows. Broad delay or aged-pending pressure can hold or
reduce admission before a reply is classified as failed. Smaller configured
growth limits still apply. Elastic worker slots remain a separate opt-in.

The **probe discovers** capacity; the **surface learns** a separate operating
recommendation per bot connection. Completed, demand-backed probes train the mapping
from actual reply delay and failure fraction to observed supported rates. The model
interpolates nearby trained cells, weighted by evidence and distance; an untrained
region requires exploration instead of inventing a capacity. More loss steepens the
recommendation even when surviving replies remain fast. Underfed traffic does not
teach a low capacity. Existing cells without qualified evidence remain historical
statistics until fresh probes train them.

`rate` is the actual current allowance, including a temporary probe.
`operatingRate` is the learned recommendation for the observed delay/loss region;
`surfacePrediction` is the recommendation before incorporating the latest observation.
Successful probes teach the higher operating point; failed probes revise it down.
The surface is consulted when recovering towards known capacity and when choosing
a lower rate after failures, rather than only being recorded as telemetry.

The error-boundary policy allows small latency fluctuations without cancelling an
increase. It probes above the learned operating point until errors expose a boundary.
This deliberately permits some failed attempts during discovery. It does not interpret
successful-but-slow replies alone as overload; a missing reply becomes failure only
at its configured reply deadline.

On an explicit failed delivery, Redis immediately reduces the shared allowance;
it does not wait for the rest of that cohort to finish. Each probe generation can
trigger that immediate backoff once, so delayed failures from the same probe do not
compound the reduction across replicas. Failures from the new, lower allowance can
trigger another reduction. After each immediate cut, all replicas pause admissions
for one observation window so the previous burst can clear; retries share this pause.
The controller then waits for the configured complete settling windows before probing.
When the cohort completes, its actual loss fraction
updates the surface and can select a lower learned recommendation only when its
classified outcome count meets `BOT_ADAPTIVE_MIN_REPLIES`. A one-request partial
window still triggers immediate backoff, but cannot establish a confident 100%
loss region or compound the cut through interpolation. Upward probing
still requires complete, current cohorts: unfinished and ambiguous replies are never
assumed successful. Conversation ordering and delivery retries are unchanged.

| Variable | Default | Meaning |
| --- | --- | --- |
| `BOT_ADAPTIVE_STRATEGY` | `errors` | Error-boundary discovery, or the previous `latency` policy. |
| `BOT_ADAPTIVE_GROWTH_PERCENT` | `25` | Upward discovery probe, 1–100%. |
| `BOT_ADAPTIVE_BOUNDARY_GROWTH_PERCENT` | `5` | Smaller probe near a previously observed failure boundary. |
| `BOT_ADAPTIVE_BACKOFF_PERCENT` | `30` | Immediate first-error reduction, 1–90%. The learned surface may recommend less. |
| `BOT_ADAPTIVE_HEALTHY_WINDOWS` | `1` | Complete current healthy windows required before probing. |
| `BOT_ADAPTIVE_MIN_REPLIES` | `8` | Classified successful replies required for a probe; also minimum qualified surface evidence. |
| `BOT_ADAPTIVE_SETTLING_WINDOWS` | `2` | Complete current windows held after a failure before probing again. |

At the default two-second window, eligible healthy probes progress from 8 to 10,
12.5, 15.625 requests/second, etc. Actual elapsed growth is slower because replies
must finish and pre-change cohorts cannot validate a new probe. A learned failure
boundary is not a permanent cap: smaller probes can discover recovery or added bot
capacity. Settings are shared policy values, not multiplied by worker count.

Use the same strategy and options on all API and worker replicas. The API also
processes actual replies and expiry/correlation feedback. Deploy consistently and
drain in-flight observations before changing strategy; this version keeps existing
Redis model keys and does not migrate or erase them. `BOT_ADAPTIVE_INITIAL_RATE`
only initializes new models, not already learned connections. No database migration,
new queue, or additional Redis connection is required.

## Fair admission during the first run

Waiting requests now receive FIFO admission tickets shared by all workers for the
same bot connection. Once a request is waiting for a permit, a newer arrival cannot
steal the next token. Previously, poll timing determined who won each token; a live
older request could wait indefinitely while newer requests continued to be sent.
Increasing the initial rate or warming the model hid that starvation without fixing it.

This changes permit scheduling, not the learned slope or its probes. The initial
rate, single-token burst bound, error backoff, Retry-After handling, actual-reply
measurement, and per-conversation delivery ordering remain in force.

Tickets use two bounded Redis sorted sets on the existing command connection.
They contain request keys, not message payloads; Kafka remains the durable delivery
queue. Polling renews a two-second lease. Cancellation removes a ticket, and an
expired lease or dispatch deadline lets the next waiter proceed. A stalled worker
that returns after its lease expires joins at the back. Waiting tickets are bounded
by `BOT_ADAPTIVE_MAX_PENDING`; their bookkeeping expires after four idle seconds.
No database migration, new service, or additional Redis connection is required.
All worker replicas must be upgraded for the FIFO guarantee; older workers ignore
these tickets during a rolling update but still share the rate budget.

Reproduce the admission race against real, isolated Redis:

```sh
OBF_TEST_REDIS_URI=redis://127.0.0.1:26389 TEST_EXPECT_FAIR=true \
  node load-tests/resilience/admission-fairness.cjs
```

The fixture gives new arrivals a polling advantage at 8 permits/second. Before the
fix, 80 new arrivals overtook an active older request, which still had no permit after
10.227 seconds. With FIFO admission, the older request got its permit in 129 ms and
no new arrival overtook it. `TEST_ADMISSION_MODULE` optionally selects an earlier
compiled admission module for the before/after comparison.

The `cold-ramp` scenario in `load-tests/resilience/adaptive-delivery.cjs` exercises
real API, WebSocket, Kafka, Redis and worker code with fixture authentication and
bot lookup (no database or S3). It starts a fresh model at 8 requests/second, uses
five worker processes with 12 slots each, ramps 50 users over 30 seconds, rotates
conversations after three exchanges, and runs for 60 seconds. The emulated bot ACKs
in 5 ms and replies in 680–740 ms. Starts are aligned within the two-second Redis
observation window to keep the first probe's timing comparable. `OBF_TEST_DIST`
selects the same compiled build for API, gateway and workers when comparing builds.

Aligned fresh-model comparison (local benchmark on an isolated host):

| Measurement | Previous admission | FIFO admission |
| --- | ---: | ---: |
| Completed exchanges | 2,351 | 2,351 |
| Client HTTP failures / missing replies | 0 / 0 | 0 / 0 |
| First reply per conversation, p95 | 2,008 ms | 1,580 ms |
| First reply per conversation, maximum | 5,627 ms | 1,724 ms |
| First reply per user, maximum | 3,981 ms | 1,697 ms |
| Any reply, maximum | 8,590 ms | 1,745 ms |
| Time before the bot received a request, maximum | 7,905 ms | 1,032 ms |

Two additional fresh-model runs with FIFO admission had maximum reply times of
1,912 and 1,941 ms, with zero failures. Their workload started at a different phase
within the observation window, delaying the first upward probe by two seconds;
these were not used as the aligned throughput comparison above. The full API
benchmark reproduced the long tail rather than a full ten-second client timeout;
the separate deterministic Redis contention fixture reproduced starvation beyond
ten seconds. These are isolated measurements, not a production latency guarantee.

The capacity-drop/recovery scenario still completed 1,464 exchanges with three
injected 502 attempts recovered through ordered retries, no client HTTP errors,
and no missing replies. All 327 tests passed (one skipped), including shared FIFO
admission, cancellation, stale-worker recovery, bounded waiting metadata, deadlines,
conversation order and retry behaviour. Type checking, build and targeted lint passed.

## Measurement

Immediately before dispatch, the worker records a Redis timestamp, outgoing activity ID, conversation ID and the existing publication watermark. Authenticated non-typing bot callbacks return a new publication watermark. Its Redis timestamp minus the dispatch timestamp measures the request-to-reply delay, including the bot and callback path but excluding OBF's admission queue. User echoes, replay and typing do not produce samples. Greeting/event requests are included when they produce a reply.

A supplied `replyToId` matches the exact outgoing activity within that conversation. Without it, a single outstanding request can use the next new bot activity. Overlapping uncorrelated samples are excluded and cannot justify raising the rate. Conversation ID and watermark alone cannot prove causality for unsolicited messages or multi-message turns; this fallback assumes one reply-producing request at a time. Only one response completes a sample. Bots intentionally producing no reply need a suitable observation policy before enabling this experiment; silence is counted as a failure after the configured reply deadline.

The controller counts explicit dispatch failures and missing actual replies. Requests that expire or lose their worker assignment after admission but before HTTP dispatch are excluded rather than attributed to the bot. HTTP 200 alone does not count as a successful reply. A reply received before a delayed HTTP ACK can complete the measurement; public POST success still waits for the HTTP ACK. No activity is resent to obtain a sample. Bot 429/503 cooldown remains honoured.

Cohorts contain requests actually admitted in a time window. A cohort trains the surface only when the window is closed and every request has a reply, failure, expiry or excluded correlation. Outstanding observations are never assumed successful. Redis CAS consumes each cohort once across all worker replicas. Redis errors cannot grant an unconfirmed sending permit.

## Previous latency strategy (`BOT_ADAPTIVE_STRATEGY=latency`)

Each OBF connection ID plus normalized endpoint URL owns its model, under the environment's dispatch prefix. Changing its endpoint starts a fresh model. There is no model per worker or per pod and replica count does not multiply the rate. Models use existing Redis command connections, with bounded pending observations and a configurable retention TTL. Worker restarts reuse the shared model; Redis data loss resets learning to its initial probe rate.

The surface is a bounded grid over reply delay and failure fraction. Each visited cell retains observation count, messages, achieved rate, and an exponentially updated throughput recommendation. The model also learns a healthy latency baseline. It records achieved sending rate and the allowance that produced each outcome, so a client or OBF capacity bottleneck is not treated as proof of bot capacity.

The current experimental rule keeps a last healthy operating point and an explicit probe history. A demand-fed connection needs at least two complete healthy cohorts and twelve actual replies before a normal increase of 5%. A probe must show a positive successful-throughput gain over the preceding healthy point before another increase. The comparison bounds the earlier short-window throughput by its sending allowance, so integer counting overshoot cannot set an unreachable target. Sending rate and successful throughput are action history and outcome counts, not additional bot sensors. Sparse low-rate cohorts accumulate evidence, and their elapsed windows count toward throughput rather than treating gaps as continuous traffic. A long idle gap resets probe confirmation, so old demand does not approve an increase after traffic resumes.

One rising observation (more than 3% and 2 ms) pauses probing. A bounded history of five cohort means detects gradual growth: with at least four observations, the latest two must both exceed the first-two mean by 5%, and their mean must exceed it by 8%. Two successive observations more than 15% above the learned healthy baseline also trigger a retreat. A single isolated delay spike only pauses probing. Retreat returns toward the last healthy rate with at least a 5% reduction, then gives the lower rate two observations to settle. Near the learned delay boundary, probes are 2% and need four healthy cohorts. Failures still trigger a stronger reduction relative to the allowance that produced them; near a learned failure boundary, a 2% recovery probe needs six healthy cohorts. These constants are explicit experimental choices, not trained universal thresholds.

The Redis decision-time window fences each rate change. Old complete cohorts and the mixed change window still contribute outcome totals, but cannot justify another increase. This prevents a backlog of old replies from approving several probes before the bot has experienced the first one. Each probe must be supported by observations from its own rate. Missing correlation and underfed allowances cannot raise the rate.

The bounded grid retains visited delay/failure cells, achieved rates, healthy operating rates and exponentially updated recommendations. The probing decision uses the learned healthy baseline, last healthy rate, achieved throughput and remembered boundaries; it is not a fitted exponential/logarithmic function or a neural network. The grid remains sparse until those operating regions have been observed. A nonzero recovery rate prevents permanent lockout. These mechanisms need measurements of stability and useful throughput, not merely a count of fewer failures.

`BOT_ADAPTIVE_INITIAL_RATE` (default 8/s) is a configurable starting probe, not a measured safe production rate or a fixed ceiling. The ordinary rate subsequently comes from observations. The legacy `BOT_DISPATCH_RATE_PER_SECOND` is bypassed while adaptive mode is enabled. Explicit bot overload cooldown still applies. Independent connections sharing the same downstream pool can affect each other; this experiment does not infer a shared pool.

## Elastic workers

`DISPATCH_CONCURRENCY` becomes the per-process minimum when `DISPATCH_ELASTIC_ENABLED=true`. `DISPATCH_MAX_CONCURRENCY` is the safety ceiling (code default is the larger of the minimum and 64). The example environment explicitly uses 256 to accommodate its legacy 256 minimum; choose a measured floor and ceiling for the deployment.

These are asynchronous dispatch slots in the existing worker Node process, not additional OS processes or independently deployed services. API, worker and gateway roles keep the established topology. Slots grow when queued work and measured HTTP occupancy show the worker is preventing dispatch. Waiting for the pacing budget does not justify growth. Actual replies are tracked after the HTTP ACK without occupying a worker slot. After sustained low occupancy, slots shrink back toward the minimum; resizing never kills in-flight work or overlaps a conversation.

Growth is bounded by the ceiling, worker RSS threshold, event-loop delay and CPU pressure. The RSS threshold measures this worker process, not aggregate pod memory. `capacityLimited` reports that additional local concurrency is inappropriate or has reached the configured ceiling. More asynchronous slots cannot manufacture CPU capacity. A deployment scaler remains responsible for adding pods when OBF itself has exhausted its capacity.

## Configuration and visibility

All replicas must use the same adaptive configuration and dispatch prefix. Defaults: window 2,000 ms; expected reply deadline 30,000 ms; pending observation limit 4,096 per connection; model retention 86,400 seconds. Reply deadlines must reflect the bot flow, particularly long-running flows; choosing them too short trains the controller on false failures. Retention must cover the observation window.

`/health/load` adds the current worker minimum/maximum, capacity-limited flag, adaptive-enabled flag, and a bounded list of learned connection summaries (allowance, reply delay, baseline, success/failure/exclusion counts, reason, last healthy rate/reply delay and visited-cell count). `/health/metrics` adds worker concurrency/bounds and adaptive/capacity flags. The older aggregate load percentage still includes queue pressure; it must not be used alone as a bot-capacity estimate.

Models are polled in rotating batches of 64 connections per worker tick, with bounded expiry/cohort processing. Large connection counts or large backlogs can delay learning updates. No new database migration, public delivery state, Redis connection per request, or bot code change is required.

## Local experiment

For successful HTTP ACKs followed by load-dependent delay and missing callbacks,
see the [silent-overload emulator](silent-overload-emulator.md). It exercises real
reply-timeout feedback without changing the controller or sending production traffic.

Use `OBF_TEST_REDIS_URI=redis://127.0.0.1:16379/13 OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092 node load-tests/resilience/adaptive-delivery.cjs <output-directory>` after building. The harness requires loopback Redis/Kafka, creates isolated topics/prefixes, starts a real API, gateway and two workers, and accepts only its local bot callback origins. It exercises fast replies with slow ACKs, increasing processing delay, a gradual rate-dependent reply delay, and fast replies selectively lost during an overload phase. `TEST_ADAPTIVE_CASE` selects one case and `TEST_ADAPTIVE_SECONDS` overrides its traffic duration. It records model snapshots and worker-slot counts for inspection. Production is not part of this test.

## Paired discovery experiment

The existing local harness additionally supports `TEST_ADAPTIVE_CASE=healthy-jitter`
and `TEST_ADAPTIVE_CASE=error-boundary`, each with 50 clients, two workers at 12
slots each, 5 ms ACKs, roughly 500 ms actual replies and two-second observation
windows. Set `TEST_ADAPTIVE_STRATEGY=latency` or `errors` to compare the same workload.
The error-boundary emulator returns 502 above 32 received attempts/second, temporarily
reduces that limit to 16 between seconds 35 and 55, then restores it. Retries count
against the emulated capacity. These are explicit simulation parameters, not inferred
limits of any real bot. Both strategies use isolated Kafka topics and Redis
prefixes. The healthy-jitter case has no injected overload errors.


### Isolated comparison

Both policies started at 8 requests/second with 50 closed-loop clients, two workers
with 12 execution slots each, two-second observation windows, a 5 ms HTTP ACK and
480–540 ms actual replies. Client round-trip measurements include OBF admission
waiting. These are single-run emulator comparisons, not production capacity claims.

| Scenario | Policy | Completed inside test window | Completed including drain | Bot 502 attempts | Client HTTP errors | Missing replies | Client p95 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Healthy, 60 s | Previous latency policy | 597 | 647 | 0 | 0 | 0 | 9,858 ms |
| Healthy, 60 s | Error-boundary discovery | 2,737 | 2,787 | 0 | 0 | 0 | 3,172 ms |
| Capacity 32 → 16 → 32, 90 s | Previous latency policy | 1,014 | 1,064 | 0 | 2 | 0 | 8,878 ms |
| Capacity 32 → 16 → 32, 90 s | Error-boundary discovery | 1,429 | 1,479 | 3 | 0 | 0 | 6,847 ms |

The faster controller reached an allowance of 38.15 at 28 seconds, discovered the
32 requests/second boundary, and cut to 26.70. When capacity dropped at 35 seconds,
it cut to 18.69 and then 13.08. All three injected 502 attempts recovered through
existing ordered retries. The allowance then increased in smaller steps, reaching
26.64 around 90 seconds after capacity had recovered. The healthy case eventually
became underfed and stopped increasing; its allowance is not a measured bot capacity.

Two earlier candidates failed this experiment: repeated immediate cuts collapsed
the allowance before the previous overload burst cleared, and a one-request partial
window produced an overconfident loss fraction. The final implementation adds a
shared one-window admission pause after cuts and requires sufficient classified
outcomes before loss interpolation can compound a cut. Regression tests cover both.

The full suite passed 323 tests (one skipped), including actual Redis/Kafka integration.
The focused learner/correlation suite passed 43 tests. Build, targeted lint, launcher
and APM bootstrap checks passed. The two-input surface interpolation and per-connection
persistence are tested separately; this emulator primarily exercises capacity/loss
changes around a roughly 500 ms reply region. No production traffic was generated.
