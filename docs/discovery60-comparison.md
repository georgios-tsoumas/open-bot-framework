# Saved-setting recovery comparison — 2026-12-12

The isolated run captured dashboard revision 2: adaptive enabled, cold-start
allowance 20 msg/s, minimum discovery interval 2,000 ms and strong-demand ceiling
60%. All other policy settings stayed at their existing defaults, including the
5% delay gate, two-times-latency discovery interval and 10/s floor. The user later
changed the ordinary dashboard connection to Fixed 40 msg/s (revision 6). That
connection uses different runtime state; all 1,325 recorded mixed-test model
samples retained the captured adaptive settings.

The immutable candidate was `b39b8b5` plus the test fixture's runtime-settings
seeding hook, subsequently committed as `7810b0f`. The Fixed-mode feature was
implemented separately while this run continued and was not in the test build.
The fixture runs real OBF HTTP/WS/API/gateway/Kafka workers against loopback
emulator bots, a dedicated Redis on port 16419 and UUID Kafka topics. No real
bot traffic was generated. Evidence remains on helvia-private under
`/home/azureuser/hbf/obf-experiments/discovery60-20261212`.

## Mixed slow-response, outage and recovery workload

Same 19,520 scheduled requests as the prior run: five slow requests in the first
two minutes, a ramp toward 50/s with varied 6–20 second replies and scattered
fast replies, increasing HTTP errors and dropped replies, total outage, then
three healthy recovery minutes at 50/s. The reference uses 10/s cold start,
10,000 ms minimum interval and a qualified 40% ceiling. This comparison changes
three settings together, so it does not isolate the effect of any single knob.

| Recovery measurement | Previous 40% run | Captured 60% settings |
|---|---:|---:|
| Requests offered | 9,000 | 9,000 |
| Failed client POSTs | 6,542 | 2,856 |
| Missing replies after accepted POSTs | 0 | 0 |
| Actual replies/s in final recovery minute | 9.77 | 34.15 |
| Allowance at end of recovery | 10/s | 46.36/s |
| Reply p95, including queue | 74.976 s | 72.985 s |

Across the complete mixed workload, successful exchanges rose from 3,356 to
7,315 and failed POSTs fell from 15,404 to 11,464. Missing replies were 760 and
741 respectively; every measured missing reply matched an injected drop.
There were zero callback errors or premature acknowledgements. The floor held.
The final 62.40/s allowance occurred during the post-workload drain and is not
the recovery-end result.

This run's delay gate stayed open during recovery, unlike the previous run.
The effective discovery decisions remained about 25–26 seconds apart: with a
roughly 12.5-second learned baseline, the unchanged latency multiplier dominates
`max(2000 ms, 2 × baseline)`. Increasing the ceiling helped when those decisions
were permitted; it did not remove the hard delay gate. The experiment demonstrates
better recovery for this run, not a resolution of the gate's failure mode.

## Finite bot capacity

Repeated the existing 180-second capacity-24 / capacity-16 / capacity-24 case.

| Measurement | Previous 40% run | Captured 60% settings |
|---|---:|---:|
| Successful replies | 2,864 | 2,554 |
| Rejected bot attempts | 70 / 2,934 | 142 / 2,696 |
| Failed client POSTs | 2,959 | 0 |
| Missing replies | 0 | 0 |

Rejected attempts are not terminal client failures: retries recovered them in
the new run. More overshoot and lower completed throughput remain concerns.
This closed-loop scenario produces different offered request counts when
fail-fast responses occur; its raw failure counts are not an equal-arrival-rate
capacity comparison. Both runs ended in recovery mode. The other four control
scenarios were not repeated in this comparison.

## Separate dashboard fixes

The selected connection's current configuration now controls the dashboard's
mode indicator, even without telemetry or with stale historical samples. Fixed
mode has an explicit per-connection shared rate, defaulting to 10 msg/s, while
existing deployment caps, retries, cooldowns and ordering remain in effect.
Validated with 491 unit/integration tests (including 43 Kafka tests), browser
checks on desktop/mobile and a real two-worker Fixed-20 smoke run: 94 successful
exchanges, zero failed POSTs or missing replies, and no multiplication of the
configured rate by worker count. Three PostgreSQL-only tests and one optional
external DirectLine-client fixture were skipped in this validation pass.
