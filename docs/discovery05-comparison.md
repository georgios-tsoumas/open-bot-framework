# Discovery latency multiplier 0.5 — 2026-12-12

Changed only discoveryLatencyMultiplier from 2 to 0.5. Both runs used captured
adaptive settings: cold start 20/s, discovery minimum 2000 ms, strong-demand
ceiling 60%, and all other defaults. The immutable controller and full-stack
fixture were identical to the discovery60 experiment. The ordinary dashboard
connection and production were not changed. All traffic targeted isolated bots.

## Mixed slow-response, outage and recovery

| Recovery measurement | Multiplier 2 | Multiplier 0.5 |
|---|---:|---:|
| Offered requests | 9,000 | 9,000 |
| Failed client POSTs | 2,856 | 6,335 |
| Failures within one second | 1,182 | 1,016 |
| Failures after at least 59 seconds | 1,674 | 5,319 |
| Missing replies after accepted POSTs | 0 | 0 |
| Actual replies/s in final recovery minute | 34.15 | 9.83 |
| Allowance at recovery end | 46.36/s | 10/s |
| Reply p95 including queue | 72.985 s | 75.698 s |

The shorter timing gate worked: normal discovery decisions occurred roughly
6–7 seconds apart. However, the separate 5% latency veto blocked growth at every
normal recovery decision. All 306 normal recovery snapshots had that gate closed;
none lacked fresh reply evidence. The recent reply mean remained above the
learned baseline plus tolerance. More frequent decisions alone did not fix recovery.
Two failed recovery requests reached the bot; the remainder did not. The 10/s
floor held. Callback errors and premature acknowledgements were both zero.

## Finite-capacity bot

| Measurement | Multiplier 2 | Multiplier 0.5 |
|---|---:|---:|
| Successful replies | 2,554 | 2,433 |
| Rejected bot attempts | 142 / 2,696 | 154 / 2,587 |
| Failed client POSTs | 0 | 8,559 |
| Missing replies | 0 | 0 |

8,303 failed POSTs returned within one second. Repeated outage/fail-fast entries
occurred during partial capacity and after capacity restored. This exposes
sensitivity in outage classification. With approximately 200 ms replies, both
multipliers still select the same 2000 ms minimum timing gate. Therefore this
single-run difference cannot be attributed to the changed multiplier alone.
The closed-loop driver also offers more requests when failures return quickly;
raw counts are not an equal-arrival-rate comparison. Repeated seeded trials are
needed to separate parameter effects from timing and cohort alignment.

## Conclusion and evidence

Do not promote 0.5 as a recovery fix from these results. The hard latency veto
and unstable outage classification need separate investigation; neither was
changed in this experiment. No new controller method was substituted.

Server evidence: /home/azureuser/hbf/obf-experiments/discovery05-20261212.
Manifest records code hashes and the single setting change. comparison.json,
per-case summaries, model histories, request traces, and outage-diagnostic.json
preserve the results. Only the dedicated test Redis container was removed after
completion; the running application and shared development Kafka were preserved.