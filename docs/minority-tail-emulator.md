# Minority reply tails and bot health

This separate emulator profile reproduces a failure shape that the broad-slowdown
and missing-callback profiles do not cover: most replies remain fast, a minority
becomes slow, and bot health fails while acknowledgements and callbacks still succeed.
It changes only the test harness. The production adaptive policy is unchanged.

## Observed evidence

The December 10, 2026 production run reached 100 users with a 10-second ramp and
no think time. It stopped after 37.486 seconds when readiness fell from 12 to 11
bot replicas. Before stopping, 1,244 exchanges completed without delivery failures:
median 842.5 ms, p95 6,591 ms, p99 10,227 ms. One WebSocket-close sampler failed
separately. The bot restarted once and all 12 replicas subsequently stayed ready
during a 306.8-second recovery watch.

The sampled controller median remained around 750–1,250 ms during load; it recorded
no reply-pressure retreats. No permanent callback loss was established: the
controller ultimately accounted for all 1,338 dispatched activities. Interrupted
client requests after the emergency stop are not evidence of bot reply loss.

These observations support a minority-tail/health regression scenario. They do
not establish a downstream arrival-rate failure threshold, per-pod traffic
distribution, CPU starvation, or the exact cause of the failed health probe.

## Deterministic profile

`load-tests/resilience/tail-overload.cjs` uses real arrivals in the preceding second.
The following values are explicit simulation parameters, not fitted production limits:

- Replies normally take 700–900 ms.
- Above 30 arrivals/s, every fifth request takes 6 seconds; every fiftieth takes
  11 seconds instead. Slow requests remain a minority, leaving the median fast.
- All requests ACK successfully and every reply is sent through the normal Bot
  Framework callback route. There are no synthetic delivery errors or omissions.
- Sustained pressure accumulates while arrivals exceed 30/s and dissipates twice
  as fast below that level. After 15 seconds of accumulated pressure, at least
  four overload-tail requests aged four seconds trigger an unhealthy HTTP probe.
- `/health` then returns HTTP 503 with simulated readiness 11/12. Replies keep
  flowing. After traffic subsides and slow work drains, five quiet seconds restore
  readiness. The fixture does not block the Node event loop, restart a process,
  or pretend to model twelve independent replicas.
- Legitimate LLM replies take 10–12 seconds. They are labeled only in test evidence
  and do not count as overload tails for the synthetic health condition. OBF gets
  neither these labels nor the synthetic health signal.

The profile constructor accepts overrides for the above parameters. The existing
silent-overload profile and its environment variables retain their behavior.

## Local scenarios

All three scenarios use 100 closed-loop clients, a 10-second ramp, a 60-second
workload, three messages per conversation, five workers with 12 slots each,
32 Kafka partitions, and a fresh adaptive model initialized at 78/s. They do not
import the production learned surface. Clients await replies for up to 31 seconds;
the actual-reply deadline is 30 seconds. Outstanding work drains, followed by
eight seconds of health observation.

| `TEST_ADAPTIVE_CASE` | Workload |
| --- | --- |
| `minority-tail-overload` | Minority overload tails and health degradation; no LLM calls. |
| `minority-tail-with-llm` | Same overload behavior plus every tenth request taking 10–12 seconds. |
| `healthy-minority-llm` | Same LLM mix with overload disabled by a deliberately unreachable threshold. |

Use a dedicated local Redis and Kafka. The harness requires loopback addresses,
unique Redis prefixes and disposable Kafka topics. No real bot is contacted.

```sh
npm run build
node --test load-tests/resilience/tail-overload.test.cjs
OBF_TEST_REDIS_URI=redis://127.0.0.1:26389 \
OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092 \
TEST_ADAPTIVE_CASE=minority-tail-overload \
node load-tests/resilience/adaptive-delivery.cjs /tmp/obf-minority-tail
```

Each trace records actual HTTP health responses, controller snapshots, arrivals,
overload-tail and LLM labels, ACKs, callbacks and client timings. Results report
`firstBotHealthFailureSeconds`, unhealthy sample count, recovery and
`protectionPassed`. A run with `protectionPassed: false` is a controller protection
failure even if every delivery succeeds and the harness assertions pass.

Assertions verify successful ACKs, no invented missing replies, all callbacks
arriving and health recovery after draining. The healthy LLM control additionally
requires health to remain good. This preserves an unfavorable controller result
as evidence instead of altering the workload to obtain a pass.

## Full-stack verification, December 10, 2026

All three runs completed on the isolated Linux host using the deployed recovery
policy, with only the emulator/harness changed. Each ran for 60 seconds plus drain.

| Scenario | Delivered / missing | Client p50 / p95 | First unhealthy probe | Guard retreats |
| --- | ---: | ---: | ---: | ---: |
| Minority overload | 2,962 / 0 | 0.869 / 6.016 s | 18.015 s | 0 |
| Overload plus LLMs | 1,994 / 0 | 0.887 / 11.025 s | 22.519 s | 0 |
| Healthy LLM mix | 3,161 / 0 | 0.857 / 11.012 s | None | 0 |

Every LLM callback arrived: 199 in the mixed overload run and 316 in the healthy
control. All runs had zero HTTP errors, callback errors and premature ACKs, and
the simulated health recovered after draining. Both overload runs recorded
`protectionPassed: false`; the healthy control passed. Median controller samples
during load remained about one second in all three cases.

This reproduces the protection gap without changing the adaptive algorithm.
It also demonstrates why a fixed p95 threshold is insufficient: the healthy
LLM control and overloaded LLM case both have approximately 11-second p95.
Future controller changes must be evaluated against both cases, including the
healthy control's throughput, rather than treating every long reply as overload.

The five focused profile tests and six existing overload/schedule tests passed,
along with the application build and JavaScript syntax/format checks.

## Five-minute rollercoaster

`TEST_ADAPTIVE_CASE=rollercoaster-tail-with-llm` uses the mixed overload/LLM
profile with exactly 10 -> 100 -> 50 -> 20 -> 100 active users, one minute per
stage. There is no reset of the controller model between stages and no ramp
within a stage. When user count decreases, excess users finish their current
exchange before parking; their outstanding replies are not cancelled. No new
request starts after 300 seconds, followed by reply draining and eight seconds
of health observation. Other worker, deadline and emulator settings stay the same.

Phase-transition logs include controller allowance, failures, guard retreats and
the observed emulator health. The trace supports separate measurements of reply
completion throughput within each minute and latency of requests started in
that minute, including replies that cross a phase boundary.

The December 10 isolated run delivered all 3,464 replies, including all 346 LLM
replies, with zero missing replies, HTTP errors or callback errors. All synthetic
health probes were healthy, but no overload tails were triggered: the controller
never exercised the profile's pressure threshold.

| Minute | Users | Completed replies/s | Client p95 | Pre-bot wait p95 | Allowance at end |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 10 | 5.57 | 11.01 s | 0.08 s | 7.20/s |
| 2 | 100 | 8.63 | 19.65 s | 12.21 s | 10.63/s |
| 3 | 50 | 12.73 | 13.05 s | 3.82 s | 15.81/s |
| 4 | 20 | 11.08 | 11.01 s | 0.07 s | 15.81/s |
| 5 | 100 | 18.05 | 14.32 s | 5.76 s | 23.38/s |

The quiet first minute revalidated the initially unused 78/s allowance down to
7.2/s. The second 100-user burst started with more retained capacity and achieved
higher throughput, but both bursts accumulated substantial waiting before bot
receipt. There were no guard retreats. This run exposes conservative recovery;
its healthy probe result does not demonstrate protection under overload.
