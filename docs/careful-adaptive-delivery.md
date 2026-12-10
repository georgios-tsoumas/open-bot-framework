# Reply-pressure protection and legitimate LLM delays

**Status: included when adaptive delivery is enabled.** The recovery revision improves mixed-load
throughput and waiting in the completed comparisons below, but does not remove
first-burst loss or improve every phase. Set only `BOT_ADAPTIVE_ENABLED=true`;
the guard and recovery use code defaults without additional environment variables.
The experiments below were isolated; no production traffic was used for them.
The latest targeted protection results are in
[the pressure-retreat verification](#pressure-retreat-verification-on-2026-12-10).
The earlier [exposure-budget comparison](#exposure-budget-verification-on-2026-12-10)
is retained, including the protection failure that motivated this follow-up.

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
For learned excess-pending pressure, severity can reduce that retained fraction
of actual traffic from 90% down to 50%:
`keep = clamp((expectedSlow + tolerance) / observedSlow, 0.5, 0.9)`.
The target remains the smaller of that result and 85% of the current allowance.
This is a relative per-connection retreat, not a fixed sending-rate cap.
This avoids taking 15% off a high allowance that was never being exercised.
Demand is checked against actual recent sending traffic (or a waiting queue),
not against the configured allowance: slow replies can self-throttle closed-loop
clients before the admission queue fills.

Pending replies provide a second, early warning: at least four replies and 25%
of pending work older than the configured grace period. This also paces admission
only after sustained pressure. It never classifies a request as failed early.
The original actual-reply deadline still determines missing-reply failures.

A learned timing profile adds an age-relative warning. Complete, successful
cohorts train a bounded histogram, including late LLM cohorts that finish out of
order. After at least 32 replies, demand-bearing probes cannot redefine this
healthy reference. For arrivals older than the greater of two seconds and twice
the learned median, the controller compares actual pending counts against the
healthy survival distribution. Pressure requires an excess greater than all of
four requests, 35% of the expected count and three times `sqrt(expected + 1)`.
This is a heuristic tolerance, not a statistical guarantee. Two consecutive
pressure windows are still required for a cut; none of these requests becomes
an artificial failure. Work preceding a cut cannot trigger another age cut.

A pressure reduction briefly pauses admission for one observation window so the
old burst can drain. It also starts a probe hold of at least six seconds and
three windows. Unused-allowance revalidation does not pause admission.
Old pending work predating the cut cannot independently cause another age-based
cut. Generation fencing prevents late failures from the already-retreated
workload from repeatedly multiplying that cut. Failures are still counted.
Fresh post-cut pending pressure continues to accumulate warnings during the
upward-probe hold and can cause a second reduction after two confirmed windows.
Rolling pre-cut completion medians alone cannot cause a second cut in that hold.

After a protective cut, upward growth also needs two consecutive healthy drain
observations. The full backlog must have no pressure and either at most one
excess slow request or non-increasing excess. Missing/gapped observations reset
confirmation; with no complete learned profile, the fallback requires no aged
pending work and a non-growing pending population (or no pending work at all).
Healthy expected LLM replies may remain outstanding. Fresh-cut evidence and
full-backlog evidence are kept separate. Snapshots expose `drainRequired`,
`drainHealthyWindows`, `backlogExpectedSlow`, `backlogObservedSlow`,
`backlogExcess` and the selected `pressureKeepFraction`.

After three underfed windows with no queue/demand, at least eight recent sends
and nonzero current traffic, an unused allowance is
revalidated at 135% of recent actual traffic, with a floor at recently proven
capacity. This is a temporary operating allowance, not an erasure of learned
capacity. See the recovery rules below. Current traffic must exercise at least
75% of the allowance. Old successes arriving after demand falls cannot justify
another increase.

## Recovery revision

The guard keeps a per-connection record of fully demonstrated capacity,
including its reply latency. Two complete successful cohorts at comparable
actual sending rates establish this record; unused configured allowance does
not. Lower quiet traffic cannot renew its age or erase a fresh higher rate.
Confidence expires after `BOT_ADAPTIVE_CAPACITY_TTL_MS` (five minutes by default).
Pressure or failures immediately reduce it and invalidate pre-cut evidence.

Recovery and exploration use steps of at most 25%
(5% near a known error boundary by default). Smaller
configured growth limits still apply. Returning to a known rate compares delay
with the latency demonstrated at that rate, rather than only the faster quiet
period. Deterioration at a constant proven load can still cause backoff.

Both kinds of increase require two healthy observation windows, fresh actual
replies, current demand and no classified failures or skipped correlations in
the active generation. Completion evidence comes from distinct elapsed windows;
a small probe changes failure fencing without discarding statistical evidence.
Quiet pacing changes neither the generation nor the capacity anchor. Pending
work stays pending and retains its original deadline.

Every increase also spends an outstanding-work budget. With learned mean reply
time `W` in seconds and fresh demonstrated rate `R` (or actual recent sending
rate when no proof exists), expected pending work is `R * W`. The budget is the
greater of eight requests and 25% of that expectation. Actual pending work above
the expectation consumes this budget, including work from earlier generations.
The remaining budget limits the increase to `remaining / max(windowSeconds, W)`.
Increases below the greater of 0.1 requests/s and 2% of the allowance are held
instead of creating pointless new generations. An untrained profile uses the
observed median for `W`; it cannot infer a slow tail before observing one.

Learning scans a bounded, rotating set of cohorts so an unfinished LLM request
does not block accounting for newer completed work. Each cohort is committed
once using the existing Redis compare-and-set. Late failures still count once
and reduce admission; cohort processing order does not change delivery order.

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
BOT_ADAPTIVE_CAPACITY_TTL_MS=300000
BOT_ADAPTIVE_SLOW_REPLY_GRACE_MS=15000
BOT_ADAPTIVE_REPLY_TIMEOUT_MS=30000
```

Only `BOT_ADAPTIVE_ENABLED=true` is required. The other values above are optional
overrides of code defaults; the default strategy is `errors`. Set
`BOT_ADAPTIVE_GUARD_ENABLED=false` to restore the previous error-only policy, or
`BOT_ADAPTIVE_ENABLED=false` to disable adaptive delivery entirely. Explicit
overrides are honored; all replicas should share settings and code version.
The grace should exceed legitimate reply duration with margin and be below the
reply deadline to provide an early age warning. It is not a request timeout.
No database migration, new Redis connection or new infrastructure is required.
Signal keys expire after 32 observation windows; histogram size is bounded.
Age comparisons require complete history for the pending population, a reply
deadline no longer than 30 observation windows, and at most 4,096 pending
requests. Otherwise only that additional age signal is disabled; the existing
median/grace guards, exposure budget and actual failure accounting remain active.
Probe-generation counters expire after the greater of 32 windows or twice the
reply deadline, refreshed by dispatch and terminal outcomes.

Adaptive snapshots expose `guardEnabled` and `replyPressure`, including median,
reference latency/rate, pending/aged counts, hold state, growth eligibility,
retreats and unused-allowance revalidations. `recovery` exposes demonstrated
capacity and its age, latency, recovery/exploration mode, probe evidence,
unresolved requests, quiet/active pacing, expected/observed slow pending counts,
probe budget/exposure and feedback horizon. `failures` still counts classified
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

## Original guard verification on 2026-12-10 (before recovery revision)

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
before enough observations arrive still need work. At that stage the guard was opt-in.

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

## Recovery verification on 2026-12-10

The recovery revision retains the mathematical controller and learned reply
surface. Tests compare it with the original guard, not with the earlier
error-only policy. No production calls, bot changes or deployments were made.

A completed Windows/WSL comparison used Node 24.15.0, isolated Redis/Kafka,
five workers with 12 slots each, and the same mixed five-minute schedule:

| Metric | Original guard | Recovery revision |
| --- | ---: | ---: |
| Delivered replies | 3,640 | 3,939 |
| Missing replies | 12 | 13 |
| Mean wait before bot receipt | 2.003 s | 1.545 s |
| Successful non-LLM p95 | 6.651 s | 5.796 s |
| Second 100-user phase: delivered replies/s | 15.86 | 20.84 |
| Second 100-user phase: mean wait before bot receipt | 3.923 s | 2.154 s |
| Second 100-user phase: successful non-LLM p95 | 7.082 s | 7.374 s |

All 395 legitimate LLM callbacks arrived in the revised mixed run. Missing
callbacks occurred during the first demand increase; there were no additional
losses during recovery. The synthetic bot itself takes longer as arrival rate
rises, so improved queue waiting does not imply every latency percentile falls.
The initial allowance of 78/s remains an intentionally aggressive fixture;
this revision does not eliminate first-burst loss.

The revised 60-second all-LLM control delivered 477/477 with no protective cuts;
its allowance grew from 8 to 8.8/s. A 90-second sudden-overload control delivered
2,011 replies with four deliberately omitted callbacks, all counted as failures
exactly once. These controls had no client HTTP errors, callback errors or
premature acknowledgements.

Several separate Windows runs terminated natively (`0xC0000409`) and are
excluded, rather than counted as controller outcomes. One request in the first
completed revised mixed run crossed a load-phase boundary during asynchronous
conversation creation. The harness now rechecks eligibility after that setup;
the subsequent Linux comparison uses the corrected harness for both versions.

A fresh sequential comparison on the recovered dedicated Linux server used
Node 22.23.2, the same code and emulator profile, isolated Redis and unique test
Kafka topics. Both runs shared a 3 GB memory limit and a two-core CPU quota;
observed test-process memory stayed below 1 GB. No other load experiment ran
alongside either measurement. Both runs used fresh per-connection models.

| Metric | Original guard | Recovery revision |
| --- | ---: | ---: |
| Delivered replies | 3,024 | 3,386 |
| Missing replies | 0 | 0 |
| Mean wait before bot receipt | 3.181 s | 2.543 s |
| Successful non-LLM p95 | 8.676 s | 7.365 s |
| Legitimate LLM callbacks delivered | 302/302 | 338/338 |

Phase delivery rates (replies arriving in each 50-second interval):

| Users | Original guard replies/s | Recovery replies/s |
| --- | ---: | ---: |
| 10 | 5.84 | 5.90 |
| 50 | 8.54 | 11.82 |
| 100 | 11.42 | 15.42 |
| 20 | 11.86 | 12.12 |
| 100 | 15.30 | 15.00 |
| 10 | 7.32 | 7.26 |

This comparison improved total delivery by 12.0%, mean admission waiting by
20.0% and non-LLM p95 by 15.1%. Improvement was concentrated in the initial
recovery from the low allowance. The second 100-user phase was slightly worse
(15.00 vs 15.30 replies/s, non-LLM p95 8.019 vs 7.699 seconds), unlike the larger
gain in that phase on Windows. The guard still made protective reductions.
These are two completed comparisons, not evidence of universally optimal
throughput. No request in either Linux run started after its schedule ended or
outside its permitted user set; no HTTP, callback or premature-ACK errors occurred.

The Linux all-LLM cold-start control delivered 520/520 before the revision and
489/489 afterwards, with no protective cuts or false failures in either run.
Final allowances were 10.648/s and 8.8/s respectively. Waiting for 80% of a probe
generation to resolve makes the first minute more conservative when *every*
reply takes 10-12 seconds: 6.0% fewer replies in this control. This revision
therefore improves the tested mixed-workload recovery, not every workload's
initial ramp. These tradeoffs remain relevant when enabling adaptive delivery;
the guard now activates with the existing adaptive enable flag.

The Linux sudden-overload control delivered 2,487 replies and intentionally
dropped 32; all 32 reached the real timeout failure counter exactly once, with
no HTTP, callback or premature-ACK errors. Together with the Windows run's four
losses, this confirms that first-burst protection remains variable. It is not a
matched before/after comparison for that scenario, and is not reported as one.

Final validation: all 36 Jest suites passed on Linux with Node 24.15.0 and real
Redis/Kafka (363 tests passed, one pre-existing skip). Build, TypeScript,
targeted policy lint, formatting and diff checks passed, as did all six emulator
profile/scheduling tests. The earlier Windows run passed 360 tests and failed
three existing timing/port-binding assertions; the same full suite passed on
Linux. A first Linux Jest attempt using Node 22 could not load ESM dependencies
inside Jest; Node 24.15.0 resolved that test-runner compatibility issue. Load
experiments on Linux ran successfully under Node 22.23.2.

Tests cover fresh versus expired capacity, legitimate pending replies, bounded
provisional exploration, stale-evidence rejection after backoff, latency at
constant proven load, single distributed probe commits, nonblocking cohort
accounting, late failure accounting and disabling the persisted guard. Raw
results, interrupted-run diagnostics and comparison charts remain outside the
repository. Temporary test Redis instances and local test Kafka were removed;
the dedicated server's existing shared infrastructure was left running.

## Exposure-budget verification on 2026-12-10

The Redis command refactor was verified independently before changing recovery;
see [the command pattern and parity checks](redis-command-pattern.md). The next
revision preserves quiet-period capacity, retains statistical evidence across
small probes, and bounds increases by extra outstanding replies and feedback
delay. A learned age distribution supplies earlier pressure feedback while
allowing the expected minority of long LLM replies.

The unchanged minority-tail emulator ran the five-minute schedule
10 -> 100 -> 50 -> 20 -> 100 users, one minute per phase, on the same isolated
server with real API/gateway/workers, Redis and Kafka. Both versions used five
workers with 12 slots each, 32 partitions, a fresh initial allowance of 78/s,
two-second windows, a 30-second reply deadline and 10% legitimate 10-12 second
LLM replies. The intentionally large initial allowance is a stress parameter;
the production code default remains 8/s. No emulator thresholds were softened.

| Users | Before replies/s | Revised replies/s | Before client p95 | Revised client p95 |
| --- | ---: | ---: | ---: | ---: |
| 10 | 5.57 | 5.53 | 11.012 s | 11.012 s |
| 100 | 8.63 | 13.92 | 19.653 s | 15.451 s |
| 50 | 12.73 | 26.13 | 13.046 s | 11.041 s |
| 20 | 11.08 | 11.30 | 11.013 s | 11.010 s |
| 100 | 18.05 | 26.65 | 14.317 s | 12.338 s |

Throughput counts reply completions inside each minute. Latency groups requests
by their start minute, including replies delivered after that phase ends. Total
delivery rose from 3,464 to 5,112 (+47.6%); both runs had zero missing replies,
HTTP errors, callback errors and synthetic health failures. Every revised LLM
callback arrived (511/511). The revised run exercised 185 overload-tail replies
and made four protective cuts, including one during draining. The old run
never reached this emulator's overload threshold. A preliminary revised run
delivered 5,043 replies, also without a health failure; it preceded the final
low-rate evidence-accumulation correction and is not the final build result.

The healthy 10% LLM control delivered 3,158 replies versus 3,161 previously, with
all 315 LLM callbacks and no protective cuts. The all-LLM control delivered
529/529 versus 489/489 in the prior recovery revision, again without false
failures or cuts. The latter starts at the code default of 8/s. These are local
controlled comparisons, not a measured production capacity.

**Remaining protection failure:** the abrupt, non-LLM 78/s stress allowance
still failed synthetic health. It delivered 1,931/1,931 replies, but health first
failed at 40.522 seconds (previously 18.015 seconds) and recovered at about 52
seconds. Four age-pressure cuts occurred, at about 13, 21, 31 and 41 seconds:
78 -> 47.4 -> 39.3 -> 33.405 -> 28.394 requests/s. The existing retreat size and
settling intervals reduced admission too slowly to avoid accumulated pressure.
This is a failed protection result, despite successful delivery and improved
rollercoaster recovery. These changes do not establish protection for arbitrary
high starting allowances; stronger pressure retreat needs a separate experiment.

The corresponding abrupt overload **with** 10% LLM replies did pass protection:
1,730/1,730 replies, all 173 LLM callbacks, zero unhealthy probes and three
protective cuts. Its previous version delivered 1,994 replies but failed health
at 22.519 seconds. Lower throughput in that stress control bought successful
protection; it should not be described as a throughput win. The healthy mixed
control above remained essentially unchanged.

The separate five-minute varying silent-loss profile delivered 3,728/3,728
replies, including all 372 LLM callbacks, with two protective cuts and no HTTP,
callback or premature-ACK errors. The earlier recovery run delivered 3,386.
Peak arrivals stayed at 23/s, below that profile's 32/s loss threshold, so this
run demonstrates prevention rather than recovery from an actual dropped reply.
Real missing-reply accounting remains covered by the Redis integration tests.

One healthy-control setup attempt failed while Kafka was still publishing
metadata for its newly created test topic. It sent no workload and is excluded
from the results. The fresh retry completed; the failed attempt's empty topic
was identified in broker logs and removed. Temporary test Redis and owned test
processes were cleaned up; the shared broker remains running. Raw results and
charts are retained outside the repository. No production deployment was made.

Final code validation passed 39 Jest suites against real Redis and Kafka:
379 tests passed and one pre-existing test was skipped. Build, TypeScript,
targeted lint and formatting passed. Eight emulator/schedule tests also passed.
The new tests cover incomplete histories, expected LLM tails, excess pending
work, out-of-order complete cohorts, shared exposure across generations, sparse
fresh evidence, tiny probe suppression and distributed one-time commits.


## Pressure-retreat verification on 2026-12-10

This follow-up closes the observed protection gap in the tested minority-tail
profile. It changes three controller behaviors: severity-dependent cuts against
actual recent traffic, fresh post-cut pressure checks during the upward-growth
hold, and two consecutive backlog-drain confirmations before growth resumes.
Old pending work can hold growth, but cannot independently cascade rate cuts.
Expected healthy LLM work does not have to reach zero to permit recovery.

The emulator and all thresholds are unchanged from the exposure-budget tests.
The same isolated server ran real API, gateway, five workers with 12 slots each,
Redis and Kafka. The cold stress cases still start at 78/s; production defaults
remain 8/s and require no new environment variables.

| Scenario | Duration | Replies delivered | Missing | Synthetic unhealthy probes | Protective cuts |
| --- | ---: | ---: | ---: | ---: | ---: |
| Cold minority-tail overload, previous revision | 60 s | 1,931 | 0 | 23 | 4 |
| Cold minority-tail overload, targeted retreat | 60 s | 1,493 | 0 | 0 | 2 |
| Sustained minority-tail overload | 180 s | 4,236 | 0 | 0 | 6 |
| Minority-tail overload + 10% legitimate LLM replies | 60 s | 1,734 | 0 | 0 | 3 |
| Healthy 10% LLM control | 60 s | 3,157 | 0 | 0 | 0 |
| Healthy all-LLM control, initial rate 8/s | 60 s | 529 | 0 | Not part of this fixture | 0 |
| Rollercoaster 10 -> 100 -> 50 -> 20 -> 100 users | 300 s | 5,171 | 0 | 0 | 3 |

The cold stress control deliberately trades about 23% of total exchanges for
avoiding the prior unhealthy interval. The sustained run exercised 313 overload
tails without failing synthetic health. The rollercoaster delivered 5,171 versus
5,112 in the preceding revision, with 149 overload tails versus 185 and three
protective cuts versus four. This is broadly retained throughput with stronger
protection, not evidence of a large throughput gain.

All 517 legitimate LLM replies in the rollercoaster, all 315 in the healthy mixed
control and all 529 in the all-LLM control arrived. The healthy mixed control was
essentially unchanged (3,157 versus 3,158). HTTP failures, callback failures and
premature acknowledgements were zero in the new runs. No production bot traffic
was generated.

Before dashboard instrumentation, all 40 backend suites passed against real
Redis and Kafka: 386 passed, one pre-existing skip. Seven new focused regressions
cover severe/moderate retreat, fresh pressure during the hold, old backlog drain,
rolling pre-cut latency, incomplete evidence, interrupted windows and increasing
excess. The existing Redis test now verifies full-backlog and fresh-history
separation. Builds, TypeScript and targeted lint also passed. Raw traces and the
before/after comparison are retained outside the repository.
