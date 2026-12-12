import json
from pathlib import Path
root = Path('/home/azureuser/hbf/obf-experiments/operator-20261212')
run = root / 'run-v2'
data = json.loads((run / 'results.json').read_text())
summary = json.loads((run / 'summary.json').read_text())
lookup = {(r['kind'],r['strategy']):r for r in summary}
report = f'''# Operator-policy experiment — 2026-12-12

## Outcome

The first virtual-time comparison favors the user's operator policy for recovery
after demand falls. In all three overloaded bot profiles and all three seeds,
every request arriving in the final feasible phase succeeded. This is a separate
experimental policy, not a production replacement. No optimizer was used and no
production code, live settings, infrastructure or application build was changed.

## Method

Implemented the operator dialogue literally: initial +2 msg/s each second;
five-second first hold and ten-second repeated-burst hold during initial discovery;
near-boundary +2/s probes every two seconds; five-second HTTP-error holds and 2/s
retreats; immediate 10/s missing-reply emergency cuts; five seconds between further
emergency cuts; ten clean seconds plus post-cut actual replies to exit emergency.
Recovery is limited by the known healthy rate from fully successful reply batches.
The 10/s floor remains in force. Dangerous high-rate memory persists for this run.
See `load-tests/explorer/OPERATOR.md` for precise measurement conventions.

Each workload offered 21,000 requests: 20/s for one minute, 50/s for three minutes,
then 30/s for six minutes. Hidden bot capacity stayed at 38/s throughout. Actual
replies varied from 5 to 20 seconds. Over-capacity traffic produced immediate 502s,
missing actual replies, or a mixture of 502/reset/missing replies. A healthy control
used capacity 80/s with the same demand and legitimate reply delays.

The unchanged equilibrium policy, operator policy and a capacity-aware reference
were tested with three seeds each: 36 runs, six hours of virtual workload, in
{data['elapsedSeconds']:.2f} seconds. The controller sees demand, queued work and
outcomes; it does not see capacity or the future workload schedule. Existing
four-attempt bounded retries are unchanged and share the admission allowance.
Retries do not count as new incoming demand.

The reference sender knows the capacity and uses the same transport/deadline model.
It contextualizes shortage and controller costs, but is not a mathematical minimum
loss oracle. It benefits from knowledge neither adaptive controller has.

## Final feasible phase

These are requests **offered in the final minute**, after demand had already been
30/s for five minutes. Each row aggregates 5,400 requests across three seeds.
Their complete outcomes, including replies after workload cutoff, are counted.

| Bot failure mode | Existing policy failures | Operator failures | Reference failures |
|---|---:|---:|---:|
'''
for kind, name in [('502','502 overload'),('silent','Missing replies'),('mixed','Mixed failures'),('healthy','Healthy slow-reply control')]:
    row=[lookup[kind,s]['phases'][-1]['failed'] for s in ['equilibrium','operator','reference']]
    report+=f'| {name} | {row[0]:,} | {row[1]:,} | {row[2]:,} |\n'
report+='''
The operator policy ended around 36–37/s on the capacity-38 profiles, while serving
30/s incoming demand and draining backlog. Allowance and completed throughput are
distinct: completions can exceed current arrivals while old queued work drains.
No missing-reply emergency was triggered by legitimate 5–20s delays in the healthy
control. Its final allowance stayed at the demand-plus-backlog target of 55/s,
rather than exploring the hidden 80/s capacity.

## Entire workload — overload costs remain visible

Each row aggregates 63,000 requests across three seeds. These raw failure totals
are **not a binary pass/fail criterion for the intentionally overloaded phase**.

| Bot failure mode | Existing policy failures | Operator failures | Reference failures |
|---|---:|---:|---:|
'''
for kind,name in [('502','502 overload'),('silent','Missing replies'),('mixed','Mixed failures'),('healthy','Healthy slow-reply control')]:
    row=[lookup[kind,s]['failed'] for s in ['equilibrium','operator','reference']]
    report+=f'| {name} | {row[0]:,} | {row[1]:,} | {row[2]:,} |\n'
report+='''
The operator policy is substantially better here, but its remaining losses cannot
all be excused as inevitable capacity shortage: the capacity-aware reference
delivers more. Discovery, delayed feedback, safety retreats and queue expiry still
have costs. In the 502-only case the operator generated 4,889 rejected bot attempts
versus 3,620 for the existing policy, while producing fewer terminal client failures.
That probing/retry tradeoff should remain explicit. In the mixed case, rejected
attempts fell from 3,279 to 795 and missing replies from 661 to 157.

Recovery does not erase the existing queue instantly. Queue p95 for final-phase
successful requests was approximately 11.5s, 11.1s and 6.5s for the operator's 502,
missing-reply and mixed profiles. Those requests succeeded, but still waited.

## Fidelity and validation

Fifteen operator/workload tests passed. Six existing simulator tests passed; the
separate Redis-Lua test was not rerun because this experiment did not start Redis.
Eight complete legacy simulator scenarios matched the pre-change implementation
exactly. All 36 new runs accounted for every request and preserved the 10/s floor.

The first implementation run exposed a translation bug: delayed timeouts could
redefine an already-reduced emergency rate as the dangerous high rate and lower
the recovery ceiling below recorded healthy evidence. This was an implementation
mistake, not evidence against the user's procedure. It was corrected, covered by
a regression test, and the complete experiment rerun. `run-v1` is retained as invalid
for policy evaluation; `run-v2` contains the corrected results.

## Scope and next validation

This remains a virtual-time experiment. It does not model Kafka partition blocking,
multi-worker races, process stalls, real network failures or actual bot pod health.
The overload emulator has a sharp failure threshold; it can fail every attempt
while the rolling arrival rate exceeds capacity. The current production policy
still runs unchanged. Distributed integration and full-stack validation of the
operator policy have not yet been performed.

The next step is to carry these exact rules into an isolated OBF integration,
preserving per-connection shared state, conversation ordering, distinct immediate
versus missing-reply signals, and fresh-reply evidence. Do not silently add an
optimizer, alternative recovery law, red-zone expiry or scaling reset to that test.

## Location

Branch on helvia-private: `codex/operator-policy-experiment`.
Evidence: `/home/azureuser/hbf/obf-experiments/operator-20261212`.
Nothing was pushed or deployed.
'''
(root/'report.md').write_text(report)
Path('/home/azureuser/hbf/open-bot-framework/docs/operator-policy-comparison.md').write_text(report)
