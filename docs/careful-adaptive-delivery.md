# Reply-pressure protection and legitimate LLM delays

**Status: opt-in local experiment.** Mixed-LLM load currently trades substantial
throughput for admission waiting. The guard defaults off; review the measured
results before enabling it in an existing deployment. No deployment was performed.

The error-based controller retains actual-reply correlation, per-connection
learned surfaces and failure backoff. An additional guard holds upward probes
and can pace admission before the actual-reply deadline. It does not change
Direct Line acknowledgements, retry policy, conversation ordering or bot code.

## Signals and decisions

All replicas share per-connection Redis state. Three completed observation
windows supply actual dispatched rate and a bounded 250 ms reply-latency
histogram (latencies above 32 seconds share the last bucket). The median requires at least eight successful replies. HTTP ACKs,
typing, replay and ambiguous/retried latency samples are not successful replies.
The existing correlation rules remain authoritative.

A broad slowdown means the median rose by at least 50% and 250 ms while actual
traffic rose at least 15% above its reference. This holds a probe immediately.
Two consecutive pressure windows while demand is present reduce admission to
the smaller of 85% of the allowance and 90% of the actual recent sending rate.
This avoids taking 15% off a high allowance that was never being exercised.
Demand is checked against actual recent sending traffic (or a waiting queue),
not against the configured allowance: slow replies can self-throttle closed-loop
clients before the admission queue fills.

Pending replies provide a second, early warning: at least four replies and 25%
of pending work older than the configured grace period. This also paces admission
only after sustained pressure. It never classifies a request as failed early.
The original actual-reply deadline still determines missing-reply failures.

A pressure reduction briefly pauses admission for one observation window so the
old burst can drain. It also starts a probe hold of at least six seconds and
three windows. Unused-allowance revalidation does not pause admission.
Old pending work predating the cut cannot independently cause another age-based
cut. Generation fencing prevents late failures from the already-retreated
workload from repeatedly multiplying that cut. Failures are still counted.
New work can produce a fresh warning and reduction.

After three underfed windows with no queue/demand, at least eight recent sends
and nonzero current traffic, an unused allowance is
revalidated at 135% of recent actual traffic. This is a temporary operating
allowance, not an erasure of learned capacity. Confirmed healthy demand can probe
up again. With the guard enabled, upward steps are at most 10% and need at least
two healthy completed cohorts; configured stricter limits still apply. Current
traffic must exercise at least 75% of the allowance. Old successes arriving after
demand falls cannot justify another increase or establish healthy capacity.

Occasional 10-12 second LLM waits do not dominate the median and remain below
the default 15-second age grace. A consistently slow healthy bot establishes its
own slow reference. The controller cannot perfectly identify a workload change
from timing alone: a broad latency shift coinciding with greater traffic can
still cause conservative pacing. A healthy request remains pending until its
normal deadline, rather than becoming an early artificial failure.

## Configuration and telemetry

```dotenv
BOT_ADAPTIVE_ENABLED=true
BOT_ADAPTIVE_STRATEGY=errors
BOT_ADAPTIVE_GUARD_ENABLED=true
BOT_ADAPTIVE_SLOW_REPLY_GRACE_MS=15000
BOT_ADAPTIVE_REPLY_TIMEOUT_MS=30000
```

The guard defaults off. Explicitly enable it within adaptive `errors` mode to
use this experiment. Set its switch to false to restore the previous error-only
policy; all replicas should share settings and code version.
The grace should exceed legitimate reply duration with margin and be below the
reply deadline to provide an early age warning. It is not a request timeout.
No database migration, new Redis connection or new infrastructure is required.
Signal keys expire after 32 observation windows; histogram size is bounded.

Adaptive snapshots expose `guardEnabled` and `replyPressure`, including median,
reference latency/rate, pending/aged counts, hold state, growth eligibility,
retreats and unused-allowance revalidations. `failures` still counts classified
actual-reply failures; it does not count protective holds or slow valid replies.

## Isolated experiments

`varying-llm-overload` repeats the 300-second schedule
10 -> 50 -> 100 -> 20 -> 100 -> 10 users, with each phase lasting 50 seconds.
Every tenth request is a legitimate 10, 11 or 12-second reply. Other requests
retain the existing load-dependent slowdown and silent-loss model documented
in `silent-overload-emulator.md`. LLM requests are explicitly never dropped so
false failure classification can be checked; they still contribute arrivals
and outstanding work. The runtime controller is not told which requests are LLMs.

`healthy-long-llm` runs 100 users for 60 seconds with every reply taking 10-12
seconds and no injected failures. Outstanding work drains after each schedule.
Both fixtures use real local API, Kafka dispatch, Redis and WebSocket delivery.
They require isolated loopback Redis and never target production.

```sh
npm run build
OBF_TEST_REDIS_URI=redis://127.0.0.1:26389 \
OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092 \
TEST_ADAPTIVE_CASE=varying-llm-overload \
node load-tests/resilience/adaptive-delivery.cjs /tmp/obf-careful
```

Use `TEST_ADAPTIVE_GUARD_ENABLED=false` for an error-only control, or
`OBF_TEST_DIST` to select a separately compiled baseline. Capture JSON results
and traces; compare losses alongside successful-only latency and admission
wait. A lower failure count alone is not proof of equal throughput.

## Verification on 2026-12-10

Experiments ran on an isolated local stack with unique Redis prefixes and Kafka
topics. There were no production calls, deployments, pushes or bot changes.
The baseline runtime was compiled from `0ae0f90` before the guard modifications;
all mixed runs used the same updated emulator and the same five-minute schedule.
Both sides used fresh models initialized at 78/s, without importing a production
learned surface. Worker capacity was fixed at five replicas with 12 slots each.

| Scenario | Error-only baseline delivered / missing | Final guard delivered / missing |
| --- | ---: | ---: |
| Five-minute varying load, every tenth request a legitimate LLM wait | 4,515 / 76 | 3,056 / 0 |
| 90-second sudden overload, no LLM additions, repeat A | 2,016 / 170 | 2,177 / 7 |
| Same sudden overload, repeat B | Same earlier baseline | 2,441 / 70 |
| Healthy 60-second all-LLM control | Not repeated | 518 / 0 |

All requests in these final guarded runs received HTTP acknowledgements. There
were no client HTTP errors, callback errors or premature ACKs. Every deliberately
omitted callback reached the controller failure counter exactly once. All 305
legitimate LLM replies in the mixed run arrived; the all-LLM control made no
protective cuts or unused-allowance revalidations, and its allowance grew from
8/s to 10.648/s without collapsing during drain.

**The tuning is not production-ready.** Mixed-load delivered count fell by
32.3%, from 4,515 to 3,056. Mean time before the bot received the request rose
from 0.331 s to 3.131 s; successful non-LLM client p95 rose from 4.050 s to
9.180 s. Overall successful client p95 rose from 11.156 s to 14.298 s. Lower loss
was bought partly with more admission waiting, not universally better latency.
The sudden-overload repeats also demonstrate that first-burst protection is not
consistent: 7 and 70 missing replies are improvements over the earlier 170,
not elimination of the failure mode. Recovery after quiet traffic and protection
before enough observations arrive still need work. The guard remains opt-in.

Final mixed-load phases (each 50 seconds):

| Users | Baseline delivered/s | Guard delivered/s | Baseline missing | Guard missing | Guard non-LLM p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 10 | 5.96 | 5.86 | 0 | 0 | 2.408 s |
| 50 | 17.12 | 8.82 | 18 | 0 | 5.667 s |
| 100 | 22.00 | 11.76 | 58 | 0 | 11.650 s |
| 20 | 11.60 | 11.84 | 0 | 0 | 2.715 s |
| 100 | 26.02 | 15.32 | 0 | 0 | 8.005 s |
| 10 | 7.40 | 7.32 | 0 | 0 | 2.408 s |

Throughput counts replies arriving within the phase. Latency and missing counts
use requests started in the phase, including later outcomes. Successful-only
latency excludes missing callbacks. No request started after the scheduled end
or outside its permitted user set. The final mixed test drained for another
12.372 seconds after its 300-second schedule; the others also drain pending work.

Diagnostics caught and corrected three implementation problems: late replies
after traffic stops must not collapse the allowance or rewrite its reference;
demand must be compared with actual traffic rather than an unused allowance;
and pressure cuts need a short admission pause to let the prior burst settle.
A separate numerical issue also affected recovery: Redis Lua JSON round trips
could make an effectively unchanged learned rate appear fractionally higher or
lower, unnecessarily restarting a probe generation. Changes smaller than one
part in a billion, with a 1e-9 absolute floor, now do not create new generations.
That numerical fix applies even with the experimental guard disabled.

Validation: build and TypeScript checks passed; all 35 Jest suites passed
(344 tests passed, one pre-existing skip), including real Redis/Kafka integration.
The six profile/scheduling tests, targeted policy lint and diff checks passed.
Tests cover legitimate slow replies, distributed single-cut coordination, old
pending-work fencing, explicit failure cooldowns, guard disable/rollback, idle
periods, bounded growth and numerical round trips. End-to-end traces and the
comparison plot are retained outside the repository.
