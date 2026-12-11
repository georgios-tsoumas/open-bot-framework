# Offline adaptive-controller explorer

This experiment calls the actual compiled `learnEquilibrium` and
`paceEquilibrium` functions without changing the production controller or any
live connection settings. An Optuna TPE search evaluates seven existing knobs.
It does not train a neural network and does not tune on production traffic.

See the [first measured comparison](../../docs/offline-explorer-comparison.md).
Its selected settings were rejected after full-stack validation; they are not
recommended production defaults.

## Running

Use an immutable build with its normal Node dependencies available. Set
`OBF_EXPLORER_DIST` to its absolute `dist` directory. The profile generator is
loaded from `../resilience/fresh-demand-profile.cjs` in this checkout, so archive
that file with the build and record both hashes for reproducible runs.

```sh
node --test load-tests/explorer/simulator.test.cjs
python3 -m venv /path/to/experiment/venv
/path/to/experiment/venv/bin/pip install -r load-tests/explorer/requirements.txt
NODE=/absolute/path/to/node /path/to/experiment/venv/bin/python \
  load-tests/explorer/search.py --trials 32 --output /path/to/new-study
```

For the real-Lua parity test, also set `OBF_EXPLORER_TEST_REDIS` to a dedicated
loopback Redis. The test only removes keys under its own UUID prefix. There is
no Redis dependency in the simulation/search itself. The test substitutes a
fixed time in the actual Lua string; production scripts are not edited.

The search persists its seed, objective, bounds, trial results and SQLite study.
Two seeds per scenario train the search; three different seeds validate the top
three distinct candidates. Unseen capacities and durations provide further scenario
holdouts. Trial 0 is the saved baseline; trial 1 changes only the latency
multiplier to 0.5. Candidate selection and deployment are separate actions.
The first study initially shortlisted a duplicate configuration; the recorded
`unique-shortlist.py` completes the missing distinct evaluation without changing
the objective or adding optimization trials. Later studies deduplicate directly.

## Model and boundaries

The virtual event queue models arrivals, a one-token shared limiter, 24 worker
slots, 60-second admission deadlines, four delivery attempts with equal-jitter
backoff, immediate HTTP rejection, asynchronous replies, missing-reply expiry,
and the controller's outage admission behavior. Retries that eventually reply
are excluded from healthy learning, matching the runtime marker contract.

Evidence uses 2-second admission cohorts, three completed signal windows for
pressure, closed-cohort scanning, and the same learning/pacing call order.
The clock phase and reply/failure variations are seeded. Eight cohort reads per
second approximate two worker replicas; real replica tick timing is asynchronous.

This is not a Kafka/network simulator. It omits partition head-of-line blocking,
HTTP/WS overhead, persistence stalls, multi-process races and the deployed
worker's 250 ms polling detail. It approximates queued worker availability and
uses unique conversations (or one outstanding request per closed-loop user).
Retries, variable response times and cohort phase make exact full-stack counts
different. Full-stack runs are required before accepting candidate settings.

The boundary simulation uses a 240-second scenario with capacity loss at
60–100 seconds; the existing full-stack boundary fixture is 180 seconds with
loss at 35–55 seconds. Both must be reported with their own measurements.

## Objective and fixed requirements

For each scenario/seed the loss is:

`100 × failed fraction + 25 × rejected-attempt fraction + reply p95 / 10 s
+ 0.1 × total allowance variation / duration seconds`.

The study score is the mean loss plus 0.2 times the worst scenario loss. For the
mixed-outage case, failed fraction and p95 cover healthy recovery only; deliberate
outage failures must not dominate recovery optimization. Other cases cover their
whole workload. Closed-loop failure counts depend on how quickly failures return;
they are not equivalent to fixed-arrival-rate comparisons.

Minimum allowance stays 10/s; cold start stays 20/s and discovery minimum stays
2 seconds. Reply deadlines, outage thresholds and minimum samples are not searched.
Feasibility requires the floor, no unresolved requests, and at most 25% rejected
attempts in the non-mixed scenarios. These are screening bounds, not a production
SLO. Review per-scenario regressions even when the aggregate score improves.

## Full-stack validation

`record-policy.cjs` is an optional test-only preload to record actual policy
inputs/outputs; `replay.cjs DIRECTORY` checks exact output parity against the
frozen build. Replay validates the policy adapter, not counterfactual behavior.
`compare-full-stack.py BASELINE CANDIDATE OUTPUT` summarizes the existing mixed
and bounded-bot fixtures independently from virtual scores.
`plot-results.py EXPERIMENT_DIRECTORY` renders the recorded search and full-stack
comparison. It expects `search-v2`, `baseline`, `tuned` and the comparison JSON.

`launch-validation.py` is the recorded server-specific launcher for the isolated
2026-12-12 experiment. It uses only loopback endpoints, UUID Kafka topics and a
dedicated Redis. Do not point it at production or reuse an output directory.
