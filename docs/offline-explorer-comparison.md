# Offline controller explorer — 2026-12-12

## Decision

The explorer is practical on one server and finds useful parameter interactions.
The selected candidate is **rejected for production**: it improves healthy
recovery but regresses on a lower-capacity slow bot and produces thousands of
terminal failures in the full-stack finite-capacity test. No production policy,
live connection settings, application build or GitHub branch was changed.

Work is committed on `codex/adaptive-offline-explorer` on helvia-private.

## Search and fidelity

Optuna TPE evaluated 32 trials, representing 23 unique configurations, over five
scenario families and two training seeds. Three distinct finalists were evaluated
with three unseen seeds, then against unseen capacities/durations. Including
duplicate validation work, 405 simulations covered 40.42 hours of virtual workload
in 599.36 seconds of search/validation wall time. Sixteen additional phase-shift
diagnostics were run separately. This is measured throughput for this prototype,
not an estimate of full-stack execution speed.

The simulator calls the existing compiled `learnEquilibrium` and
`paceEquilibrium` functions unchanged. Seven tests passed, including observation
parity with the actual Redis Lua, deterministic outcomes, quiet demand, deadline
handling and reproduction of the 5% latency veto. Replaying full-stack observations
matched all 4,172 recorded policy decisions exactly.

Admission uses virtual time; no wall-clock waiting for LLM delays. The model
includes a one-token shared limiter, worker slots, retries, deadlines, asynchronous
replies, missing replies, and cohort learning. It approximates transport and worker
scheduling and does not model Kafka partition blocking or multi-process races.
The virtual boundary case also differs in duration and capacity-loss timing from
the existing full-stack fixture; their counts must not be treated as identical
experiments. See `load-tests/explorer/README.md` for the precise objective and bounds.

An initial search was stopped after a simulator bug allowed an already-expired
request to consume a permit. Those results are retained but marked invalid in
`invalid-first-search.txt`; the corrected run is `search-v2`. A duplicate finalist
was replaced by the next distinct configuration for validation, without adding
optimization trials or changing the objective.

## Selected settings — experiment only

Trial 14 had the lowest validation loss among the three distinct finalists:
37.20 versus baseline 54.77, a 32.08% reduction. Selection used validation scores;
the separate scenario holdouts were not used to select a different candidate.

| Setting | Baseline | Candidate |
|---|---:|---:|
| Discovery latency multiplier | 2 | 1 |
| Discovery latency tolerance | 5% | 35% |
| Learned delay half-life | 120 s | 240 s |
| Error backoff | 20% | 10% |
| Maximum recovery step | 40% | 60% |
| Strong-demand ceiling | 60% | 60% |
| Failure-boundary memory | 60 s | 60 s |

Cold start remained 20/s, minimum discovery interval 2 seconds, and floor 10/s.
The pure controller and all other settings were unchanged. Multiple parameters
changed together: results do not isolate the causal effect of a single knob.

## Virtual validation — average across three unseen seeds

| Scenario | Baseline failed fraction | Candidate failed fraction |
|---|---:|---:|
| Mixed workload, healthy recovery only | 61.06% | 25.47% |
| Fast finite-capacity bot | 31.60% | 0% |
| Slow finite-capacity bot | 53.05% | 59.61% |
| One slow request per minute | 0% | 0% |
| Healthy latency drift | 0% | 0% |

Quiet demand preserved the 20/s allowance throughout. The further slow-capacity
holdout (28/s capacity, longer workload) worsened from 60.08% failed requests to
76.84%. That regression alone prevents recommending the aggregate winner.

Moving the same baseline mixed workload through eight offsets within the
two-second cohort window produced 2,790–6,516 recovery failures. The selected
candidate produced 1,025–2,502 and no latency-veto closures in those phase runs.
This confirms sensitivity to observation timing and the value of testing multiple
phases; it does not erase the lower-capacity regression.

## Real full-stack validation

Both runs used the existing immutable fixture and controller build from the
saved-settings comparison: API, gateway, two workers with 12 slots each, Redis,
32 Kafka partitions and loopback emulators. All settings were seeded only into
UUID-isolated test connections. Full-stack runs recorded policy observations
with the same preload. No real bot or paid API received test traffic.

| Healthy recovery measurement | Baseline | Candidate |
|---|---:|---:|
| Offered requests | 9,000 | 9,000 |
| Failed client POSTs | 6,429 | 2,935 |
| Missing replies after accepted POSTs | 0 | 0 |
| Actual replies/s in final minute | 9.82 | 32.80 |
| Allowance at recovery end | 10.00/s | 45.78/s |
| Reply p95 including queue | 75.580 s | 72.694 s |

| Finite-capacity measurement | Baseline | Candidate |
|---|---:|---:|
| Successful replies | 2,568 | 3,149 |
| Failed client POSTs | 0 | 4,817 |
| Rejected bot attempts | 77 | 244 |
| Missing accepted replies | 0 | 0 |

The candidate's finite-capacity failures include 4,633 responses within one second,
concentrated around outage-mode entries at approximately 38 and 56 seconds. This
is a serious failure-mode regression despite more completed replies. Closed-loop
clients issue more requests when failures return quickly, so raw offered counts
are not equal across the two capacity runs. Both runs preserved the 10/s floor.
Callback errors and premature acknowledgements were zero in all four full-stack cases.

## Next proposed experiment

Do not install these settings. Replace aggregate-only selection with explicit
per-scenario regression limits for terminal failures, missing replies and overload.
Include additional slow-capacity profiles and exact full-stack capacity-loss timing
in training and keep independent holdouts. Calibrate the simulator's outage/fail-fast
transitions before using it as a recommendation engine. These are proposed changes
to the next experiment; they were not silently applied to this one.

## Evidence

Server directory: `/home/azureuser/hbf/obf-experiments/explorer-20261212`.
The directory contains the SQLite study, every trial, recorded source hashes,
frozen source archive, validation summaries, phase diagnostics, full-stack request
traces, policy replay results, comparison JSON and plot. The dedicated Redis test
container is removed after completion; the application and shared development
Kafka are preserved. Nothing was pushed.
