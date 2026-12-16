# Adaptive – Capacitor

Choose **Bots → select a bot → Advanced throughput settings** or follow **Configure** in Operations. Choose **Adaptive – Capacitor**, review the changes, acknowledge them and save. Operations shows the configured mode beside the bot name and the sampled RC filter, limiter and fuse under **Controller state**.

Existing adaptive connections stay on **Adaptive – Empirical** by default. Fixed rates remain in effect. Switching controllers preserves separate learned rates and safety state until model expiry. Pending replies keep their original deadlines and count toward their original controller’s signals. Conversation order, retry budgets and endpoint cooldowns remain shared. Fixed and Empirical do not enforce the Capacitor fuse.

Wait until all roles run 2.3.2 before saving reply expectations. For rollback to 2.3.1, restore both reply lists to their deployment defaults and save before downgrading. Older workers reject the new override keys. Before downgrading to 2.3.0, restore both fuse fields to their defaults and save to remove the new override keys. No additional database migration or Redis connection is required. For a binary rollback to 2.2.1, restore deployment defaults for connections with 2.3.0 overrides and reapply compatible overrides before downgrading. Older workers cannot validate the new keys.

To make Capacitor the deployment default, set the same values across all roles sharing a dispatch prefix.

```dotenv
BOT_ADAPTIVE_ENABLED=true
BOT_ADAPTIVE_STRATEGY=capacitor
```

Per-connection overrides take precedence. With the default strategy of `operator`, no environment change is required to select either adaptive policy in Operations.

## Circuit controls

| Control | Default | Effect |
| --- | --- | --- |
| Slow-blow fuse threshold | 20 failures | Tolerate this many qualifying failed attempts. Set 0 for immediate protection. |
| Slow-blow fuse window | 10 s | Count qualifying failed attempts in this rolling window. |
| RC time constant | 3.926 s (rounded) | Smooths both increases and decreases in demand. |
| Queue resistance | 5 s | Divides waiting work by this duration to sustain sends during a dip. |
| Limiter release | 10 s | Sets the exponential return toward the recovery target. |
| Limiter headroom | 5% | Reserves capacity below the observed breaking point and sustained successful rate. |

## Admission

Every unique enqueue contributes to incoming demand for one second. Waiting work can sustain the prior allowance up to one fifth of the queue per second. Take the larger of that rate and current arrivals. Apply the same exponential filter in both directions with a 3.926 s time constant. The 50 ms admission guard expires work with too little time left before its dispatch deadline. It counts as a delivery loss.

### FIFO timing

When admission advances, Redis publishes the hashed key of the next waiting request. The owning worker rechecks admission immediately using the existing Redis subscriber. All other workers ignore the hint. A hint cannot grant a permit, bypass a retry delay or authorize a send while a cooldown is active. The original timed poll remains in place for dropped notifications. Pub/sub carries no message bodies. The per-conversation scheduler and Redis ownership checks continue to enforce ordering.

With a queue, the Redis token bucket retains up to 5 ms of excess time, capped at one quarter of a permit. This compensates for whole-millisecond timers. A new arrival at an empty queue cannot accrue idle credit. The fuse computes spacing from the previous permit and discards all timing credit. Admission can run closer to the selected rate under sustained load, so a fixed minimum higher than the capacity of surviving replicas can still cause a full outage.

## Transport fuse

The default slow-blow fuse tolerates 20 qualifying failed POST attempts in a rolling 10 seconds. The 21st trips it immediately. Set the threshold to 0 for the original first-failure behavior. The threshold accepts 0–10,000 failures and the window accepts 1–300 whole seconds. Settings apply to newly admitted POST attempts. Upgrade all workers before saving new overrides.

HTTP 502, a connection reset and a full POST timeout all count toward the same connection-wide total. A failed retry counts as another attempt. Repeating the same Redis receipt write counts only once. Successful retries do not erase earlier faults. Redis time determines the window. Failures exactly one window old drop out. Operations displays the sampled count and the number that trips the fuse.

The **Reply expectations** list is empty by default. Only selected activity types and named events require replies. Their deadline defaults to 120,000 ms. A qualifying failed POST still counts toward the fuse even if a reply is optional. HTTP 429 and 500, timeouts shortened by the dispatch deadline and missed bot replies do not increment the fuse. The limiter and ordinary emergency policy still respond to terminal transport failures and missed replies independently. A higher threshold delays protection during a real outage, particularly at low request rates.

The next adaptive permit, including a retry, must respect the configured minimum across the whole connection. At 10/s it requires at least 100 ms since the previous permit. A trip does not retract permits already granted. The latch uses the same connection and endpoint identity as admission. It persists across worker restarts and idle periods. A new qualifying failure renews the clean window.

The counter clears on a trip. Each qualifying failure while tripped restarts the clean period. Release requires ten clean seconds and a successful POST acknowledged for work admitted during the trip. With reply tracking enabled it also requires a correlated reply. With the list empty the limiter uses acknowledged POSTs for recovery, without treating them as actual bot replies. The evidence can come from different activities in the same generation. Replies from retries remain ambiguous and cannot unlock the fuse. The model update and reset check the generation and last failure atomically. The controller resumes the limiter's gradual release toward sustained successful throughput. The default 120 s protection period and the 10/s minimum remain in force.

## Observability and tests

The worker snapshot includes the last sampled fuse state, filter output, limiter level and stage in `adaptiveConnections[].capacitor`. This snapshot may lag the atomic admission decision by a control tick. Compare permits, actual POSTs, reply counts, dispatch wait and expiries separately.

Run `npm test -- --runInBand` with isolated `OBF_TEST_REDIS_URI` and `OBF_TEST_KAFKA_BROKERS` to include the integration suites. They create temporary keys and topics. The tests cover shared permits, duplicate receipt writes, a renewed error racing reset, stale evidence, fixed mode, application failures and a 502 followed by ordered retry.
