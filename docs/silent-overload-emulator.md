# Bot overload with successful ACKs and missing replies

`TEST_ADAPTIVE_CASE=silent-overload` exercises the existing API, Kafka dispatch,
workers, Redis reply correlation and WebSocket delivery against a loopback bot.
The emulator acknowledges every received request with HTTP 200 after 5 ms, but
above a configurable arrival-rate threshold it deliberately omits some callbacks.
There are no injected 429/502 responses and no direct writes to the controller model.
Missing replies become failures only through OBF's real reply-expiry path.

## Connection to the observed load tests

The 10/20/50/100-user tests showed rising delay without delivery-error feedback.
Sampled controller reply-delay medians were approximately 571/868/1545/1868 ms.
The 100-user run was stopped at 27.6 seconds for replies exceeding ten seconds;
one bot lost readiness and restarted. HTTP acknowledgments did not expose that
health failure. The captured controller counters subsequently recorded replies
for all 883 dispatched activities, so permanent callback loss was **not** established
by that run. It is an explicit additional failure mode in this emulator.

Observed completed throughput is not a measurement of the downstream arrival
rate at which a bot fails. The numerical thresholds below are configurable test
assumptions, not a fitted production capacity. The profile reproduces the observed
shape (delay rising with load, long tails, successful ACKs), then adds missing
callbacks to exercise failure feedback. It does not simulate health-probe failure,
a pod restart or a real event-loop stall.

## Deterministic profile

The input is the number of HTTP attempts received in the trailing second, including
retries. It is not the number of users or the controller's permitted rate.

- Ordinary reply delay: `600 + 75 * max(0, arrivalsPerSecond - slowdownRps)` ms.
- Every twentieth received request has four times that delay; all delays cap at 12 s.
- No replies are dropped at or below `dropRps`.
- Above that point, the loss fraction increases linearly, reaching
  `maxLossFraction` at `maxLossRps` and remaining capped there.
- Fractional loss accumulates deterministically. The same rate sequence produces
  the same drop decisions; there is no random seed to tune for a preferred result.
- Once arrivals fall below the drop threshold, new requests stop losing replies.
  Previously dropped replies remain absent; they are not silently restored.

| Environment variable | Default | Meaning |
| --- | ---: | --- |
| `TEST_SILENT_SLOWDOWN_RPS` | 12 | Start increasing delay above this observed arrival rate. |
| `TEST_SILENT_DROP_RPS` | 32 | Start accumulating missing-reply loss above this rate. |
| `TEST_SILENT_MAX_LOSS_RPS` | 48 | Rate at which the maximum loss fraction is reached. |
| `TEST_SILENT_MAX_LOSS_FRACTION` | 0.75 | Maximum fraction of accepted requests without callbacks. |
| `TEST_ADAPTIVE_SECONDS` | 90 | Workload duration; outstanding requests are drained afterward. |

For example, normal delays at 12/16/24/32 arrivals per second are
600/900/1500/2100 ms. Sustained arrivals of 40/s produce 37.5% missing callbacks;
48/s and above produce 75%. These are deliberate stress parameters.

The scenario uses 100 closed-loop clients, a ten-second ramp, three exchanges per
conversation, five worker processes with 12 slots each and 32 Kafka partitions.
It initializes a **fresh** model at 78 requests/s to represent the allowance seen
before the live test; it does not import the production learned surface. Elastic
concurrency is off. The adaptive algorithm is otherwise unchanged.

The controller reply deadline is 30 seconds; each client waits 31 seconds after
its ACK. This prevents a slow but valid callback from being mislabeled as missing
by the old harness's 1.8-second wait. Consequently, this scenario intentionally
exposes the delay before missing-reply failures become available to the controller.
Existing scenarios retain their original timing defaults.

## Run locally

Use an isolated Redis instance and the local test Kafka broker. The harness requires
loopback Redis and creates unique test Kafka topics and Redis prefixes.

```sh
npm run build
node --test load-tests/resilience/silent-overload.test.cjs
OBF_TEST_REDIS_URI=redis://127.0.0.1:26389 \
OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092 \
TEST_ADAPTIVE_CASE=silent-overload \
node load-tests/resilience/adaptive-delivery.cjs /tmp/obf-silent-overload
```

The JSON result includes intentional drops, client missing replies, HTTP errors,
peak arrival rate and final learned models. The trace retains every received
request, scheduled delay, loss fraction, ACK, omitted reply and actual callback,
along with controller snapshots. Evidence is written before assertions.

The scenario verifies that every intentionally dropped request still received an
ACK, never received a callback, and reached the real controller failure counter
exactly once. It also checks that slow valid replies were not misclassified as
missing. Client HTTP failures caused by admission deadlines remain visible in the
results; they are not confused with emulator HTTP rejections. An unfavorable
controller outcome is a valid experiment result, not a reason to soften the profile.

## Isolated verification, 2026-12-10

With the default profile and unchanged `errors` controller, a 90-second workload
plus reply draining produced:

| Measurement | Result |
| --- | ---: |
| Received requests, all HTTP-acknowledged | 2,186 |
| Successful actual replies | 2,016 |
| Intentionally missing replies | 170 |
| Controller-classified failures | 170 |
| Emulator HTTP rejections / client HTTP errors | 0 / 0 |
| Callback errors | 0 |
| Peak observed arrivals in a trailing second | 58 |
| First loss to first observed controller failure | 32.274 s |
| Initial / final sending allowance | 78 / 26.754 requests/s |
| Controller backoffs | 3 |

All callback-loss and acknowledgment assertions passed. The four focused profile
tests passed, as did the build and syntax/format checks. This is a deliberately
synthetic missing-reply experiment. It demonstrates genuine reply-expiry feedback
and its delay; it does not demonstrate that the current controller protects a bot
before its response deadline, nor does it claim these thresholds describe a real bot.

The existing healthy-jitter regression also passed: 2,783 replies,
zero missing replies, zero HTTP errors and zero callback errors. An initial
regression launch failed during local Kafka topic metadata initialization, before
traffic; the sequential rerun completed successfully.

## Five-minute varying-load experiment

`TEST_ADAPTIVE_CASE=varying-silent-overload` keeps the same emulator and controller
settings but changes the number of active closed-loop users every 50 seconds:

| Time | Users allowed to start new requests |
| --- | ---: |
| 0–50 s | 10 |
| 50–100 s | 50 |
| 100–150 s | 100 |
| 150–200 s | 20 |
| 200–250 s | 100 |
| 250–300 s | 10 |

Each user waits for a reply or the 31-second client deadline before sending again.
Reducing load parks the excess users after their current requests finish; it does
not cancel them or erase delayed failures. Sockets remain available for replies.
The last request must start before 300 seconds. Pending requests then drain, so
wall-clock runtime can exceed five minutes. Initial model rate remains 78/s and
the learned model is preserved throughout all six phases; the controller is not
reset at transitions. This is a fixed five-minute schedule; overriding its total
duration without changing the schedule is rejected before traffic.

```sh
OBF_TEST_REDIS_URI=redis://127.0.0.1:26389 \
OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092 \
TEST_ADAPTIVE_CASE=varying-silent-overload \
node load-tests/resilience/adaptive-delivery.cjs /tmp/obf-varying-load
```

The result records absolute workload boundaries. Half-second snapshots include
target users, controller state, and worker loads; phase transitions are also
printed during execution. Missing exchanges retain the time the client stopped
waiting, in addition to the original request time. This allows lost requests to be
assigned to their originating phase while timeout feedback is plotted at the
later time when the controller actually learned it.

When comparing phases, distinguish throughput (replies arriving during that
interval) from latency/loss for requests started in the interval, which can finish
later. Successful-reply latency excludes missing replies: show failure counts
alongside it rather than treating silence as a fast response.

### Five-minute result, 2026-12-10

The workload ran for 300 seconds, followed by 3.544 seconds of drain/cleanup.
It received 5,717 HTTP-acknowledged requests, delivered 5,590 replies and omitted
127 callbacks. All 127 were classified by the controller. There were no HTTP or
callback errors. No request started after the workload deadline or outside its
scheduled user set. The six profile/scheduling tests and all end-to-end invariants
passed; runtime controller code was unchanged.

| Seconds | Users | Allowance start/end (requests/s) | Delivered replies/s | Successful request p95 | Missing replies |
| --- | ---: | --- | ---: | ---: | ---: |
| 0–50 | 10 | 78 / 78 | 12.44 | 1.108 s | 0 |
| 50–100 | 50 | 78 / 54.6 | 20.24 | 3.567 s | 34 |
| 100–150 | 100 | 54.6 / 26.754 | 21.90 | 4.517 s | 93 |
| 150–200 | 20 | 26.754 / 26.754 | 15.82 | 2.558 s | 0 |
| 200–250 | 100 | 26.754 / 32.520 | 27.36 | 5.215 s | 0 |
| 250–300 | 10 | 32.520 / 34.146 | 13.84 | 2.406 s | 0 |

Latency and loss above are attributed to the request's start phase, including
outcomes arriving later. Delivered throughput counts replies arriving in the time
window, so drain from a previous phase can contribute. Missing replies are excluded
from successful-response latency; they must not be interpreted as fast outcomes.

The first callback was omitted at 50.519 s; the first shared backoff was observed
at 81.032 s, a 30.513-second blind interval. Further cuts occurred at 114.045 and
148.060 seconds. The last omitted reply originated at 145.126 seconds. The 20-user
recovery phase produced no new losses while 40 earlier failures reached the model.

The second 100-user phase delivered 24.9% more replies per second without new
missing replies. However, mean time before bot receipt was 1.397 s and successful
client p95 was 5.215 s; loss mitigation did not establish a low-latency guarantee.
An additional probe raised the allowance to 34.146/s at 251.105 seconds, after
load had fallen. That final allowance was not tested under another high-load phase.
The run demonstrates useful learning and recovery, but still exposes delayed
first-overload protection and unverified capacity after the final probe.

## Subsequent guard experiment

The results above describe the original error-only controller. The adaptive test harness
also enables the reply-pressure guard by default. Runtime deployments include
the guard when `BOT_ADAPTIVE_ENABLED=true`, without another flag. To reproduce the
error-only policy on the current build, set `TEST_ADAPTIVE_GUARD_ENABLED=false`.
See `careful-adaptive-delivery.md` for mixed legitimate LLM delays, the additional
controls and the separate before/after results. The overload thresholds above
remain unchanged.
