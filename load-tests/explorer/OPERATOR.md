# Operator-policy experiment

This is the user's explicitly described operator procedure, implemented separately
from the production equilibrium policy. No parameter optimizer is involved.
It is a virtual-time experiment; the policy is not wired into OBF workers.

## Literal rules

- Start at 20/s with the existing minimum of 10/s.
- Initial discovery adds 2 msg/s each second, toward incoming demand plus 5/s
  when a queue exists. Quiet demand does not reduce a previously working allowance.
- During that initial ramp, the first HTTP-error burst holds for five seconds.
  A clean hold resumes the original ramp. A second burst gets a ten-second hold;
  further errors during that hold cause an immediate 2/s retreat, then five seconds
  of observation. This preserves the initial operator-dialogue example.
- After retreat, probing near the boundary adds 2/s every two clean seconds.
  An HTTP-error burst holds the current rate for five seconds. Further errors
  cause a 2/s retreat; another five-second observation follows each retreat.
  If the hold is clean, observe two more seconds and resume small probes.
- Actual missing-reply timeouts immediately cut 10/s. Continued distress allows
  another 10/s cut every five seconds, including timeouts from older traffic.
  Never go below 10/s.
- Emergency exit requires ten error-free seconds and an actual reply from traffic
  dispatched after the last cut.
- Recovery moves toward the known healthy rate, derived from fully completed
  successful reply batches. It does not chase unmet demand beyond that rate.
- Remember the high rate reached before emergency as a red zone for this run.
  Old timeouts may cause more cuts; they must not redefine the reduced emergency
  rate as the dangerous high rate or erase earlier successful-reply evidence.

## Measurement conventions

The emergency timings and completed-batch definition were explicitly confirmed
by the user. Other measurement conventions are recorded in each run manifest:
one-second controller observations, one-second unique-arrival demand measurement,
two-second reply batches, 30-second reply expiry, 60-second admission deadline,
and the same four-attempt bounded retry policy for both controllers. Retries consume
the same allowance and are excluded from incoming-demand measurement.

A healthy batch earns credit for the lesser of its applied allowance and achieved
admission rate. An unused allowance cannot establish capacity. Batches with failed,
unfinished or skipped/retried evidence do not establish the healthy rate. The
dangerous-region memory persists for this experiment; expiry, scaling signals and
cross-restart persistence have not been added.

## Workload and fair evaluation

Each ten-minute workload has 21,000 explicit arrivals:

| Interval | Incoming demand | Bot capacity |
|---|---:|---:|
| 0–60 s | 20/s | 38/s |
| 60–240 s | 50/s | 38/s |
| 240–540 s | 30/s | 38/s |
| 540–600 s | 30/s | 38/s |

Replies take a deterministic, seeded 5–20 seconds. Above the rolling one-second
capacity limit, bot attempts fail with 502s, silently omit replies, or produce a
mixture of 502/reset/missing replies. This is a deliberately sharp overload model;
it can lose every attempt while sustained arrival pressure exceeds capacity.
A fourth, healthy control has capacity 80/s and identical demand/reply delays.
Neither demand-following controller receives the hidden capacity value.

For each workload and seed, compare the unchanged equilibrium policy, the operator
policy, and a reference sender that knows the capacity. The reference uses the same
transport approximation, queues, deadlines and retries. It is not a mathematical
oracle: millisecond scheduling and near-deadline ACK races can still cause losses.

Overload request loss is not automatically a controller failure. Report sustainable
delivery, overshoot, missing replies, retry cost, deadlines and backlog separately.
The capacity-aware reference contextualizes shortages and controller overhead; it
does not imply an uninformed controller could achieve its result without discovery.
The final feasible phase separately checks whether new requests are still lost
after demand has been lower for five minutes. Legacy backlog may still be draining.

## Running and scope

Use the immutable build described by the main explorer README:

```sh
node --test load-tests/explorer/operator-policy.test.cjs \
  load-tests/explorer/operator-workload.test.cjs
OBF_EXPLORER_DIST=/path/to/immutable/dist node \
  load-tests/explorer/run-operator.cjs /path/to/new-output-directory
```

The shared simulator retains its existing default path. Eight unchanged scenarios
were compared against the pre-change simulator with exact output equality. The
simulator still approximates worker and transport scheduling; it does not reproduce
Kafka partitions, multiple worker races or process resource pressure. Distributed
integration and a real full-stack run remain separate work.
