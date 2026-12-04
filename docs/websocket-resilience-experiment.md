# OBF controlled delay and connection resilience

On 3 December 2026, controlled experiments on helvia-private reproduced two independent failure paths: upstream bot acknowledgements exceeding OBF's five-second HTTP timeout, and outbound WebSocket buffers growing behind non-reading clients. They also reproduced an inaccurate socket count when one conversation reconnects repeatedly.

The unchanged baseline was `188b8fc6c5b2c2979d299121ce9e43789da6fdac`. The experimental changes are on `codex/websocket-resilience`. These are three separate processes on one server with real Redis and fixture bot/credential lookup, not a reproduction of production ingress or database load. No production endpoint, ngrok tunnel or paid bot API is involved.

## What the delay experiment established

At 600 persistent sockets and 50 incoming messages/second for 60 seconds:

| Bot behavior | Client POST results | Replies received | POST p95 | Reply p95 |
| --- | --- | --- | --- | --- |
| Immediate ACK and reply | 3,000 HTTP 200 | 3,000 | 7ms | 9ms |
| ACK delayed 5.5s, immediate reply | 3,000 HTTP 400 | 3,000 | 5,007ms | 12ms |

In the slow-ACK run, each process held 200 WebSockets, peak RSS was approximately 144–148MiB and the one-second samples showed no accumulated WebSocket send buffers. This failure did not require socket saturation.

The independent-delay matrix showed that delaying only the callback by 5.5s still returned successful POSTs, with replies arriving around 5.5s. Delaying both ACK and reply produced failed POSTs followed by successful replies. Bot HTTP 500 and reset errors also became HTTP 400 at the client. This follows `DirectlineConversationService.userReplyToConversation`: Axios times out after 5,000ms, and all dispatch failures become `BadRequestException`. A bot callback is authenticated and published independently, so it can arrive before or after that failure.

The recovery sequence held the same 600 sockets open: 500 healthy sends, 750 slow-ACK sends, then 500 healthy sends. All 750 slow-ACK POSTs failed while all replies arrived. Instrumentation saw up to 84 in-flight bot requests and outbound HTTP sockets per process. Once the delay was removed and outstanding requests drained, the next 500 POSTs all succeeded with p95 8ms and replies p95 10ms, without restarting OBF. Roughly 250 outstanding calls at 50/s and a five-second timeout are expected from the request residence time.

This is an ambiguous delivery outcome: a failed client POST does not prove the bot failed to process the activity. Blind retries can duplicate bot processing. The experiments do not establish which internal HBF operation causes its production delays. Increasing the timeout alone increases retained in-flight work; it does not resolve acknowledgement semantics or idempotency.

## What the socket experiments established

Eight of twenty TCP readers were paused while the emulator returned padded 64KiB replies at 100 incoming messages/second for 30 seconds. On unchanged OBF, the final sampled send buffers totaled approximately 47.28MiB. All 1,800 replies for the twelve healthy clients arrived. The test ended before a process exhausted memory: it demonstrates growing retention, not a measured crash threshold.

With the initial gateway hardening, the eight stalled transports were closed by the send deadline and buffered bytes returned to zero while the workload continued. All 1,800 healthy-client replies still arrived, with reply p95 10ms. The subsequent twelve healthy recovery sends also succeeded. RSS did not consistently decrease: V8 allocation/GC and retained history affect it, so bounded send buffers should not be presented as a measured RSS improvement.

Opening one conversation 80 times left 80 real sockets but a reported count of one on the baseline. With the changes, only the newest socket remained, the count matched reality, and the replacement counter recorded 79.

After killing one process, 30 replies for its disconnected clients were retained and all 30 arrived after explicit reconnection to survivors. This validates replay through the surviving processes; it does not validate production ingress failover.

A two-minute run with 1,200 persistent sockets (400 per instance), at 50 messages/second, completed 6,000 HTTP 200 responses and 6,000 replies. POST p95 was 7ms and reply p95 was 9ms on this local network. Peak RSS was 142–144MiB per process, with no sampled outbound backlog or gateway eviction events. This is a short soak, not an hours-long endurance result.

## Initial gateway changes

- Actual transport accounting, including closing/replaced sockets, rather than conversation-map size.
- Authentication before upgrade and HTTP 503 admission refusal at configured capacity; readiness remains independent of fullness.
- Explicitly close replaced local sockets, with forced termination after a close deadline.
- Ping/pong liveness and send-age deadlines.
- Per-socket and aggregate pending-send byte budgets, plus a bounded live queue during replay. Overloaded readers close with 1013; pending activities remain available in Redis within retention.
- Bounded Redis snapshot pages and byte-sized replay frames, waiting for write callbacks between frames. Existing publication-cursor ordering and legacy behavior are preserved within documented bounds.
- Replay timeout, bounded shutdown, and load-probe buffer/counter telemetry.

| Configuration | Default |
| --- | --- |
| `MAX_WS_CONNECTIONS` | Unset means unlimited; set from a measured instance budget |
| `WS_MAX_BUFFERED_BYTES` | 4MiB per transport |
| `WS_MAX_TOTAL_BUFFERED_BYTES` | 64MiB aggregate application send/replay reservations |
| `WS_MAX_REPLAY_QUEUE_BYTES` | 1MiB per conversation during replay |
| `WS_REPLAY_PAGE_SIZE` | 128 activities |
| `WS_REPLAY_TIMEOUT_MS` | 30,000 |
| `WS_HEARTBEAT_MS` | 30,000; terminate after an unanswered ping at the next check |
| `WS_CLOSE_TIMEOUT_MS` | 1,000 |
| `WS_SEND_TIMEOUT_MS` | 10,000 |
| `WS_MAX_INBOUND_BYTES` | 65,536 |

All new numeric settings must be positive integers. Budgets cover application buffering, not kernel TCP buffers or all process memory. Legacy numeric histories are bounded to 1,024 activities during socket replay; a larger legacy history is rejected rather than sorted without a bound. Large individual outgoing frames exceeding the configured send budget are rejected by closing the socket. Tune limits against actual maximum activity sizes and replay needs.

## Remaining architecture work

This stage does not add cross-instance single-owner leases, isolate the gateway into its own production process, bound bot dispatch concurrency, change HTTP error classification, introduce HTTP idempotency, extend history retention or define a new expired-watermark recovery protocol. Production ingress distribution also remains unverified. These are separate changes requiring their own compatibility and failure tests.

Keep the current five-second dispatch behavior in the experimental baseline. Use the emulator to test proposed timeout, concurrency and acknowledgement changes explicitly before adopting them. There is no measured reason yet to attribute these reproduced failures to the `ws` engine or to start a language rewrite.

Run instructions and scope are in [the harness README](../load-tests/resilience/README.md). Raw traces, metrics and summaries from these runs are stored on helvia-private under `/home/azureuser/obf-resilience-results/`. `baseline-delays` was a failed fixture startup; `baseline-delays-valid` is the valid matrix. `hardened-failover` demonstrated delivery but hit a harness shutdown error after the deliberate kill; `hardened-failover-valid` is the successful rerun with cleanup fixed. Preserve both records.
