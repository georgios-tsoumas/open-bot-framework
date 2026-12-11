# Demand-qualified 40% discovery experiment

Baseline: `357051e` (equilibrium controller). This separate comparison changes
only the discovery ceiling and its demand qualification. CUBIC is not included.
No push or deployment is part of the experiment.

Normal discovery retains its 1–25% step unless two consecutive, distinct
observation windows show both actual sends at least 85% of current allowance
and a nonzero, non-shrinking admission backlog. Qualified discovery uses
`1% + 39% * pressure`, where the existing pressure is admission waiting count
divided by two seconds of completed throughput, capped at one. Thus 40% is a
ceiling, not a guaranteed step. Poll retries alone cannot qualify the boost.

These are unchanged: 10–40% learned-capacity recovery, failure memory, error
fallback, the 10/s floor, expiry handling, fresh post-increase completed-cohort
requirements, decision intervals, the +5% latency discovery gate and bounded
latency corrections. The existing HTTP failure classification is also unchanged
for this paired comparison; the separate CUBIC branch retains its narrower
transport-failure classifier for independent evaluation.

The two-window counter is optional persisted state. Older models start with no
qualified windows and retain their rate and learning. Multiple polls in one
window cannot count as multiple observations; gaps, unused allowance or a
shrinking/empty admission queue break the qualifying sequence.

Repeat the baseline's six controlled scenarios on local OBF with emulator bots:
mixed slow ramp/outage/recovery, finite capacity, three lost/restored bots,
worker topology changes, slow–quiet–slow and fast-to-slow replies. Preserve all
failures and compare achieved reply throughput, not allowance alone. Do not
change the latency gate or timing during these runs.

## Measured result (2026-12-11)

Candidate `0eefe5d`, compared with the preserved `357051e` 25% run. All six
scenarios completed on the isolated server with emulator bots; no production
traffic or bot source changes. The unchanged-code check suites passed 441 tests,
with one optional external DirectLine client fixture skipped.

| Measurement | 25% baseline | Demand-qualified 40% |
|---|---:|---:|
| Mixed case, final recovery-minute actual replies/s | 19.15 | 9.77 |
| Mixed case, recovery failed POSTs / 9,000 | 4,863 | 6,542 |
| Mixed case, allowance at end of recovery | 24.93/s | 10/s |
| Mixed case, recovery reply p95 including queue | 74.657 s | 74.976 s |
| Finite-capacity bot successful replies | 2,874 | 2,864 |
| Finite-capacity rejected attempts | 58 / 2,932 | 70 / 2,934 |

The stronger ceiling did not fix the mixed case. At all six sampled normal-mode
recovery decisions, strong demand qualified, but the unchanged 5% delay gate
blocked discovery. For example, at 546 seconds the learned mean was 12.14 s,
the recent mean was 13.20 s, and allowance remained 10/s despite queued work.
The original run had a different learned delay profile and an open gate at its
recovery decisions. These are single variable-delay runs: the evidence identifies
the active gate, not a general claim that a 40% ceiling inherently reduces speed.
The post-workload drain eventually reached 17.07/s; that is not recovery-phase
throughput and must not be used to call the experiment successful.

The quiet control retained its 16.97/s allowance and learned reference across
five sparse slow requests. The slow-only and fast-to-slow controls had zero
failed POSTs or missing replies. Losing/restoring three emulated bots produced
46 deliberately lost replies and ended in normal mode at 48.24/s. Scaling and
restarting workers produced no aggregate shared-budget violations; 12 requests
around the forced kill expired, and no replies were lost after an accepted POST.
The finite bot retreated 1.73 s after its first rejection, but remained in recovery
at the end. Every scenario preserved the 10/s floor.

Do not treat this candidate as a validated recovery improvement. The next
method change needs to address the delay gate explicitly; it was not changed
during this experiment. Advanced dashboard tuning exposes the gate tolerance
and delay sensitivity so subsequent agreed experiments can vary those settings.
