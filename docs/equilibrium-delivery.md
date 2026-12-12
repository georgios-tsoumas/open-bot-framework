> This documents the explicit `equilibrium` strategy. OBF 2.2.0 defaults to the [operator policy](operator-policy-plan.md).

# Default adaptive delivery

`BOT_ADAPTIVE_ENABLED=true` selects the equilibrium controller. No additional flag is required. The initial allowance and hard minimum are 10 messages/second per bot connection, shared by every worker through Redis. Allowance is a ceiling, not a guaranteed achieved rate or a requirement to generate traffic. Elastic worker slots remain independently configured.

## Feedback and recovery

Complete successful cohorts teach the healthy achieved throughput and reply-delay baseline. The throughput reference uses a 60-second half-life; the delay baseline uses 120 seconds and recent delay uses 20 seconds. At least eight actual replies are required for an eligible cohort. Sparse traffic cannot establish a capacity from insufficient samples or erase an existing reference.

Demand waiting for admission, normalized against completed throughput, controls step size. Recovery grows by 10–40% toward the retained healthy reference. Normal discovery grows by 1–25%. A subsequent increase requires completed work admitted after the last increase. Fast HTTP acknowledgements alone cannot authorize growth while actual replies are missing.

The ratio of learned to recent delay supplies a weak correction (power 0.1, bounded to 0.9–1.1); ordinary downward adjustments are capped at 2% per decision. Slow 6–20-second replies are not failures before the configured actual-reply deadline (30 seconds by default). No controller can distinguish a lost reply from a still-running request before that deadline without additional bot information.

Failed deliveries trigger retreat and a temporary boundary. A completed cohort with at least eight classified outcomes and at least 90% failures confirms an outage. The shared allowance remains 10; requests unable to obtain immediate admission fail rather than sitting in the outage queue. Already acknowledged requests can still miss their later callback. Two fresh complete successful cohorts authorize exit from outage. Old pre-recovery losses cannot repeatedly undo new evidence.

## Existing state and rollout

The Redis key namespace is unchanged. Before first admission, a worker atomically upgrades a legacy model with compare-and-set. Concurrent ticks also upgrade registered idle models. This preserves current allowance (repairing values below the floor), counters, pending reply markers, FIFO admissions and tokens. It seeds a reference from qualified healthy achieved samples, or previously verified capacity when appropriate; configured rate alone is not treated as proven capacity. Fresh successes remain necessary before growth. Existing experimental models retain their state.

Do not run old and new policy writers concurrently. Drain and stop the old worker fleet, then start the new version using the same Redis prefix and Kafka topic/group. Kafka retains unfinished dispatch work, subject to existing expiry. Restarting a new-version worker does not reset or multiply the shared allowance. No SQL migration or Redis flush is required.

Use the same strategy on all replicas. The default is `equilibrium`; explicit `errors` or `latency` selects legacy behavior. A deliberate whole-fleet legacy switch retains historical fields and removes equilibrium state on first access. Guard/growth settings belonging to those legacy policies do not tune equilibrium. `BOT_ADAPTIVE_EQUILIBRIUM_EXPERIMENT` is obsolete.

The Operations dashboard reports the learned healthy average and current equilibrium mode. Historical legacy guard data retained during upgrade is not presented as current pressure evidence.
