# Operator delivery controller: implementation and rollout plan

## Release status

Target version: **2.2.0**. The operator policy passed the virtual-time comparison
described in [the results](operator-policy-comparison.md), and is now integrated
in `src/features/dispatch/operator-policy.ts` as the default adaptive strategy.
The independent experimental reference remains in `load-tests/explorer`.
See [runtime validation](operator-runtime-validation.md) for release evidence.
`BOT_ADAPTIVE_ENABLED=true` enables it; disabling adaptation selects Fixed mode.

## Objective

Follow incoming demand while protecting the bot through measured delivery
outcomes. When demand exceeds capacity, accept bounded queueing and explicit
failures rather than treating an impossible workload as a controller defect.
When demand becomes feasible again, recover toward demonstrated healthy capacity
and drain the backlog. Do not explore capacity beyond the demand target.

Preserve the Direct Line acknowledgement contract, per-conversation ordering,
bounded at-least-once retries, and the shared rate budget across replicas.

## Inputs and measurement contract

- **Demand:** unique incoming activities per second, excluding retries. An
  outstanding queue permits an additional 5 msg/s target for draining backlog.
- **Immediate transport distress:** 502, connection reset/refusal, and transport
  timeouts. Record distinct outcomes once; do not repeatedly count a cumulative
  error total. A 502 does not by itself prove which component failed.
- **Missing actual replies:** an eligible dispatched request reaches its reply
  deadline without a correlated actual bot response. These trigger emergency
  handling even when the HTTP acknowledgement succeeded.
- **Successful reply evidence:** a completely successful dispatched cohort,
  credited at the lesser of its applied allowance and achieved send rate.
  Configured capacity, unused tokens, typing, echoes and replay are not evidence.

The experiment uses one-second observations, two-second reply cohorts, a
30-second actual-reply deadline and a 60-second admission deadline. Legitimate
5–20-second replies are included. Conversation/activity correlation must retain
the existing ambiguity rules; conversation ID alone cannot pair overlapping work.

Generic application 500 responses must remain distinct from transport distress.
Respect 429 and Retry-After independently. An upstream application error that is
returned as an actual response must not be relabelled as a missing reply.

## Exact operator rules

| Situation | Action |
|---|---|
| Initial allowance | 20 msg/s in the tested configuration; minimum 10 msg/s |
| Initial discovery with unmet demand | Add 2 msg/s each second, up to demand plus 5 msg/s when queued |
| First immediate-error burst during discovery | Hold for 5 seconds; resume the initial ramp if clean |
| Second discovery burst | Hold up to 10 seconds; another error during the hold immediately cuts 2 msg/s, then observe for 5 seconds |
| Near-capacity probing | Add 2 msg/s, then observe for 2 seconds |
| Immediate errors during probing | Hold for 5 seconds; persistent errors cut 2 msg/s and start another 5-second observation |
| Clean hold or retreat | Observe for 2 more seconds before another probe |
| First missing-reply timeout | Enter emergency and immediately cut 10 msg/s |
| Continuing emergency distress | Further 10 msg/s cuts no more often than every 5 seconds |
| Emergency stabilization | 10 error-free seconds and successful actual replies from traffic dispatched after the last cut |
| Emergency recovery | Add 2 msg/s every 2 seconds toward the known healthy rate, bounded by demand |
| Low or absent demand | Do not reduce a working allowance solely because demand fell; unused allowance does not send traffic |

All cuts retain the 10 msg/s floor, including total outages, as explicitly
requested. This is a minimum allowance, not a requirement to generate traffic.
Bounded retries and deadlines remain in force; do not retain doomed requests
indefinitely or bypass the shared budget with retries.

Old missing-reply timeouts still count as distress. They must not overwrite the
remembered dangerous high rate with an already-reduced emergency rate or erase
previous healthy evidence. The experiment retains the first emergency high-water
boundary for the run and never probes into it again. Healthy recovery evidence
comes from fully completed successful batches, not clean POST acknowledgements.

The reference implementation is authoritative for the tested transitions. Do not
silently replace it with a PID controller, fitted curve, optimizer, or different
probe/recovery law during integration.

## Implementation sequence

1. Port the pure state machine to the production TypeScript policy layer, keeping
   the experiment as an independent reference. Run identical observation traces
   through both implementations and compare every state transition and rate.
2. Connect unique demand, transport outcomes, missing-reply outcomes and completed
   cohorts to existing dispatch/reply observation paths. Count each outcome once,
   distinguish retries, and timestamp dispatch rather than queue admission for
   bot-response timing.
3. Store controller state per bot connection in the shared Redis model. Make
   decision, outcome consumption and allowance updates atomic across worker
   replicas. Multiple replicas must not multiply the additive ramp or cuts.
4. Preserve Kafka per-conversation ordering and existing retry deadlines. Retries
   consume the same allowance and do not inflate demand. Fixed mode continues to
   use its explicit configured rate.
5. Expose mode, reason, allowance, demand, achieved sends/replies, healthy rate,
   dangerous boundary, hold time and emergency evidence in the dashboard.
   Existing advanced settings must clearly distinguish applicable controls from
   controls belonging to the previous policy.
6. Validate in an isolated stack, then promote upstream to downstream develop,
   inspect deployment health, and only then promote downstream main.

Before enabling the production port, explicitly settle the lifetime of dangerous
boundary and healthy-capacity evidence across restarts, configuration changes and
bot scale changes. These were deliberately not invented in the experiment.
Migration must preserve valid existing data and must not interpret stale success
as current proof of healthy capacity. Document rollback behavior for model state.

## Validation gates

- State-machine parity with the literal reference, including late timeouts,
  repeated emergency cuts, clean-post-cut evidence, low demand and the floor.
- Shared-state tests with multiple workers: one decision per observation,
  no duplicated outcome consumption, and one shared admission rate.
- End-to-end tests through Kafka, Redis and an isolated bot emulator: immediate
  502s/resets/timeouts, silent replies, mixed faults and legitimate slow replies.
- Replay the measured 20 → 50 → 30 msg/s workload with fixed capacity 38/s and
  seeded 5–20-second replies. Include the healthy capacity-80 control.
- Test sparse demand, cold start, retries, expired queued requests, restart during
  emergency, mode changes and recovery after reduced demand. Record incomplete
  work after the traffic cutoff rather than dropping it from the denominator.
- Report terminal failures, rejected attempts, missing replies, queue latency,
  reply latency, allowance, actual sends, completions and remaining queue
  separately. A falling queue caused by rejection is not successful draining.

Demand above capacity is an intentional stress condition, not an automatic test
failure. Evaluate whether the controller protects and recovers, and separately
measure the losses and delay it introduces compared with the capacity-aware
reference. Do not dismiss all losses as unavoidable.

## Evidence already obtained

The virtual benchmark ran 36 cases: four bot profiles, three random seeds and
three controllers. Each run offered 21,000 requests over ten simulated minutes.
The operator policy ended around 36–37 msg/s on capacity-38 profiles.

For requests arriving in the final feasible minute, each row covers 5,400 requests:

| Failure profile | Existing equilibrium policy failures | Operator failures |
|---|---:|---:|
| 502 overload | 515 | 0 |
| Missing replies | 4,040 | 0 |
| Mixed failures | 1,137 | 0 |
| Healthy slow replies | 0 | 0 |

The operator policy caused more rejected attempts in the 502-only case despite
fewer terminal failures. Recovery still included queueing delay. The comparison
report preserves full-workload totals and these tradeoffs.

Fifteen operator/workload tests and six existing simulator tests passed; eight
legacy scenario outputs matched the unmodified simulator exactly. This evidence
does not yet cover real Kafka scheduling, distributed workers or bot pod health.

## Promotion and rollback

Keep the source of truth in `georgios-tsoumas/open-bot-framework`. Merge forward
into `Helvia/open-bot-framework:develop`, retaining downstream-specific commits,
then promote develop to main. Never merge downstream history into upstream.

For a documentation/experiment-only release, production behavior remains unchanged.
For the future production policy release, require the integration gates above,
record the exact commits and configuration, and watch both delivery outcomes and
bot readiness during rollout. Roll back to the prior application image and its
compatible controller state if those checks regress. A successful image build
alone is not evidence that the controller works in the live stack.

## Integrated state lifetime and rollback

Version 2.2.1 gives the emergency ceiling and dangerous boundary a shared
lifetime of 120 seconds by default. A new emergency or an actual reduction while
protected restarts the interval. A hold alone does not. The normal recovery
checks still apply before upward probes can resume. Workers use the existing
Redis cut timestamp when upgrading 2.2.0 models. A restart preserves the timer
and successful-batch evidence. Endpoint changes create a separate model.

The original model is saved once at `<model-key>:pre-operator` during upgrade,
with the same retention. Rollback uses an explicit strategy across the entire
fleet. Restoring a saved model is an operator action after stopping controller
writers, not an automatic deletion of live evidence. Do not mix strategy settings
across replicas. Fixed mode does not erase the operator's boundary.

Production telemetry and state transitions use Redis server time. Distinct outcomes
are counted atomically when their reply marker is finished, and a model CAS consumes
those cumulative counters once across replicas. One shared decision per second
prevents additional workers from multiplying the ramp. Idle catch-up is limited
to one observation step. Unique receipt creation records demand; retries consume
allowance without inflating that demand.
