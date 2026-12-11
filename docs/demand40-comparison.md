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
