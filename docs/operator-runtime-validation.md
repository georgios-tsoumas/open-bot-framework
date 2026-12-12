# OBF 2.2.0 operator runtime validation

## Release scope

The operator policy is wired into the actual dispatch workers and is the default
when `BOT_ADAPTIVE_ENABLED=true`. No additional environment variable is required.
The policy follows the [approved operator plan](operator-policy-plan.md).
The previous equilibrium/error/latency strategies remain explicit alternatives.
Advanced settings show the operator's applicable admission controls and Fixed mode.
The dashboard reports demand, allowance, actual replies, full queued demand,
successful-batch capacity, dangerous boundary, mode and decision reason.

API and client package versions are **2.2.0**, including both lockfiles.
The new durable per-bot settings table uses the existing startup migration path;
its creation and repeated migration execution were tested against PostgreSQL.
There is no Direct Line acknowledgement or conversation-ordering contract change.

## Actual local stack

The mixed run used the real API, gateway, two worker processes, Kafka and Redis,
with a loopback emulated bot. There were 12 worker slots per process and 32 Kafka
partitions. All topics and Redis keys belonged to unique test namespaces.
No production bot, paid API, or live load test was used.

Demand was 20 msg/s for one minute, 50 msg/s for three minutes, then 30 msg/s
for six minutes. Hidden bot capacity remained 38 msg/s. Actual replies took
5–20 seconds. Above capacity, the bot produced a seeded mixture of 502s,
connection resets and missing actual replies. The controller did not receive
the capacity or future workload schedule.

Results include terminal outcomes after the traffic cutoff:

| Arrival phase | Offered | Successful actual replies | Failed requests |
|---|---:|---:|---:|
| warmup | 1,200 | 1,200 | 0 |
| overload | 9,000 | 6,267 | 2,733 |
| lower-demand | 9,000 | 8,841 | 159 |
| final-minute | 1,800 | 1,800 | 0 |

The final allowance was **36 msg/s**; the minimum observed allowance
was **10 msg/s**. Transport and missing-reply distress caused
emergency cuts, then the controller recovered toward completed successful-batch
evidence. The feasible final minute delivered all 1,800 requests.
Overloaded-phase losses are reported rather than automatically declaring the
controller defective. The remaining deadline/retry costs are not hidden.

The healthy control used the same demand and legitimate delay distribution with
capacity 80/s. It delivered **21,000 / 21,000** requests with zero failed POSTs,
missing replies, callback errors or premature acknowledgements. Actual scheduling
jitter means measured one-second demand is not always exactly the nominal rate;
the controller follows measured arrivals, not the workload file.

## Test harness correction

An initial run shared a Redis fixture limited to half a CPU and 128 MiB with
other tests. It hit that resource limit and failed to sustain the allowed rate.
Those measurements were retained, but do not qualify the controller's capacity.
An overlapping rerun was explicitly aborted and its UUID resources cleaned up.
The qualifying mixed run used a fresh model, no other test workload, and Redis
with two CPUs and 512 MiB available. The final run is `mixed-v4`; the healthy
control is `healthy-v2`. The controller rules were not changed to improve these
results. The healthy control's latency is not an isolated performance benchmark.

## Regression evidence

- 55 backend suites passed: 514 tests passed and one was skipped.
- After the final queue-telemetry change, 10 targeted controller/metrics tests
  passed. The admission policy and worker behavior were unchanged by that update.
- The TypeScript policy matched the independent experimental reference at all
  5,400 observations across three seeded traces.
- Real Redis tests covered duplicate-demand suppression, one decision across
  replicas, once-only failure consumption, application-error classification,
  actual post-cut replies, restart state and legacy-model backup.
- Real PostgreSQL tests covered the settings migration, durable revisions,
  propagation, reset and deletion behavior.
- Type checking, frontend/backend production builds, all 10 launcher tests and
  all 10 APM bootstrap tests passed.
- Existing Kafka tests covered ordered bounded retries and acknowledgement
  behavior; the full-stack workload additionally observed actual WebSocket replies.

## Reproduce serially

Use dedicated loopback Redis and a local Kafka broker with sufficient headroom.
The fixture creates and deletes its own UUID Kafka topics. Never point it at
production infrastructure. Build the checkout first, then run one case at a time:

```sh
npm run build:all
export OBF_TEST_REDIS_URI=redis://127.0.0.1:16422
export OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092
node load-tests/resilience/operator-full-stack.cjs mixed /tmp/obf-operator-mixed
node load-tests/resilience/operator-assess.cjs /tmp/obf-operator-mixed
node load-tests/resilience/operator-full-stack.cjs healthy /tmp/obf-operator-healthy
node load-tests/resilience/operator-assess.cjs /tmp/obf-operator-healthy
```

The assessment checks complete request accounting, the 10/s floor, no client or
callback errors, no premature ACKs, and zero failures in the feasible final minute.
It also requires all healthy-control requests to succeed. Workload manifests,
per-request traces and summaries are written outside the checkout.

## State and rollout

Old counters, pending correlation and the shared token budget are retained.
The new operator state starts at the configured initial allowance, default 20/s;
old configured allowances are not converted into healthy proof. The previous
serialized model is retained at `<model-key>:pre-operator` for the configured
retention period. The operator boundary and healthy evidence survive restarts.
No automatic boundary expiry or scale-triggered reset has been introduced.

Use one strategy across worker replicas. Disabling adaptation now uses an explicit
Fixed rate (default 10/s), rather than an uncapped bypass. Saved equilibrium
settings do not control the operator's fixed, tested transition timings.

Promotion order is upstream develop, downstream develop, then downstream main.
Downstream-specific commits stay downstream. Successful local tests qualify
promotion; deployment readiness and the active strategy must still be checked
after each downstream rollout.
