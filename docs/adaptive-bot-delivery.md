# Experimental per-connection learning and elastic workers

This opt-in experiment implements a two-input learned response surface: actual bot-reply delay and failed-delivery fraction determine an aggregate sending rate for each OBF bot connection. It does not change the bot or the Direct Line acknowledgement contract. `BOT_ADAPTIVE_ENABLED=false` and `DISPATCH_ELASTIC_ENABLED=false` preserve existing dispatch behaviour.

## Measurement

Immediately before dispatch, the worker records a Redis timestamp, outgoing activity ID, conversation ID and the existing publication watermark. Authenticated non-typing bot callbacks return a new publication watermark. Its Redis timestamp minus the dispatch timestamp measures the request-to-reply delay, including the bot and callback path but excluding OBF's admission queue. User echoes, replay and typing do not produce samples. Greeting/event requests are included when they produce a reply.

A supplied `replyToId` matches the exact outgoing activity within that conversation. Without it, a single outstanding request can use the next new bot activity. Overlapping uncorrelated samples are excluded and cannot justify raising the rate. Conversation ID and watermark alone cannot prove causality for unsolicited messages or multi-message turns; this fallback assumes one reply-producing request at a time. Only one response completes a sample. Bots intentionally producing no reply need a suitable observation policy before enabling this experiment; silence is counted as a failure after the configured reply deadline.

The controller counts explicit dispatch failures and missing actual replies. Requests that expire or lose their worker assignment after admission but before HTTP dispatch are excluded rather than attributed to the bot. HTTP 200 alone does not count as a successful reply. A reply received before a delayed HTTP ACK can complete the measurement; public POST success still waits for the HTTP ACK. No activity is resent to obtain a sample. Bot 429/503 cooldown remains honoured.

Cohorts contain requests actually admitted in a time window. A cohort is learned only when the window is closed and every request has a reply, failure, expiry or excluded correlation. Outstanding observations are never assumed successful. Redis CAS consumes each cohort once across all worker replicas. Redis errors cannot grant an unconfirmed sending permit.

## Learned surface and exploration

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

Use `OBF_TEST_REDIS_URI=redis://127.0.0.1:16379/13 OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092 node load-tests/resilience/adaptive-delivery.cjs <output-directory>` after building. The harness requires loopback Redis/Kafka, creates isolated topics/prefixes, starts a real API, gateway and two workers, and accepts only its local bot callback origins. It exercises fast replies with slow ACKs, increasing processing delay, a gradual rate-dependent reply delay, and fast replies selectively lost during an overload phase. `TEST_ADAPTIVE_CASE` selects one case and `TEST_ADAPTIVE_SECONDS` overrides its traffic duration. It records model snapshots and worker-slot counts for inspection. Production is not part of this test.
