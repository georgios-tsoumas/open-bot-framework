# Operations dashboard

The admin UI opens at `/`. It includes per-connection adaptive delivery
charts, a controller decision timeline and fleet capacity. Bot connections,
credentials and WebChat remain available through the navigation.

No additional environment variables, Redis clients or infrastructure are
required. Live advanced settings add the `adaptive_settings` table through the
included startup migration. Build with `npm run build:all` and launch with
`npm run start:prod`. Each API process publishes its local stack sample every
five seconds. Adaptive history requires adaptive delivery to be enabled through
`BOT_ADAPTIVE_ENABLED=true` or the per-connection advanced settings.
Whole-pod capacity requires the stack launcher (`OBF_STACK_MODE=1`).

## Advanced throughput settings

Open **Bots** and select the connection. **Advanced throughput settings** and its sections open by default. You can collapse them individually. You can also use **Configure** beside the selected connection on the read-only Operations page. The panel warns: **Do NOT change these settings unless
you know what you are doing.** Changes require reviewing the before/after values,
acknowledging the warning, and choosing **Save and apply**. Merely opening the
panel or loading defaults/history does not change traffic.

Choose **Fixed**, **Adaptive – Empirical** (the 2.2.1 operator) or **[Adaptive – Capacitor](capacitor-worker.md)**. The selected mode appears beside the bot name. Capacitor adds live controls for RC time constant, queue resistance, limiter release, headroom and the slow-blow fuse threshold and window. The default trips on the 21st qualifying failure in a rolling 10 seconds. The controller card shows the latest sampled filter output, limiter level and fuse state.

Available controls depend on the strategy. They include fixed sending rate, minimum and cold-start allowances,
pending-reply limits and deadlines, failure backoff and fallback, growth holds,
recovery steps, discovery steps, demand qualification, learning half-lives, and
delay sensitivity. Field descriptions include units, valid ranges and effective
deployment defaults. The minimum allowance cannot be set below **10 msg/s**.
An initial allowance change affects new models only; changing settings preserves
existing learning. Deadlines of already admitted requests remain unchanged.

Settings apply to the selected connection across all workers, not to each pod
individually. Database overrides take precedence over deployment defaults. The
API publishes revisioned configuration through the existing Redis connection;
workers cache it for one second. A five-second reconciliation loop republishes
durable settings after Redis loss. Under healthy infrastructure, allow up to six
seconds for propagation. A pending status means the database save succeeded but
runtime publication has not been confirmed; it is not an all-worker acknowledgement.

The last 20 saved revisions include the configured admin identity, timestamp,
overrides and resolved values. **Load into form** prepares an earlier revision
for review; **Restore defaults in form** prepares removal of the overrides.
Neither applies until saved. Concurrent edits return a conflict rather than
overwriting another session. The API requires the existing admin JWT; bot and
Direct Line tokens cannot read or write these settings.

Live tuning is available for regular HTTP bot connections using the operator, capacitor or legacy equilibrium
controller. Dummy endpoints bypass it. The deployment default, observation window and history
retention are read-only deployment settings. Process roles, Kafka topology,
worker resource limits, HTTP retry/Retry-After policy and transport timeouts stay
deployment configuration; they are not controller tuning values. Keep deployment
defaults consistent across replicas.

The migration adds only the new configuration table and a cascading foreign key
to the bot connection. It is tested against PostgreSQL, including repeat startup.
The MySQL migration variant is provided but has not been integration-tested.
No additional migration is needed for subsequent dashboard edits.

## Reply expectations

In either adaptive mode, add an **Activity type** such as `message` or `invoke`, or an **Event name** such as `webchat/join`. Names are exact and case-sensitive. An event name applies only to activities with type `event`. Adding the type `event` requires replies for every event, including likes. To require ordinary messages and the greeting while keeping reactions silent, add the type `message` and the event name `webchat/join`. Typing indicators are always excluded.

The default list is empty. With no entries, reply delay and missing callbacks do not control throughput. Empirical and Capacitor use POST acknowledgments when recovery requires fresh evidence. POST retries, transport failures, the Capacitor fuse and conversation ordering remain active. Bot callbacks still reach clients.

The reply deadline defaults to **120,000 ms** (1,000–300,000 ms). Existing environment and bot overrides take precedence. Each new dispatch uses the rules and deadline active at admission. This does not extend the HTTP timeout or Kafka dispatch budget. Provide `replyToId` when possible. A callback without an ID can be attributed only to a single pending tracked activity and may be ambiguous when a bot sends unsolicited replies.

The advanced settings API accepts arrays `requiredReplyTypes` and `requiredReplyEvents` with up to 64 names each. The deployment default for activity types is `BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES`. Clear the list in bot configuration to override a nonempty deployment default. Upgrade all roles before saving these new overrides. Older workers reject unknown keys.

## Reading the graphs

- **Adaptive throughput:** the shared per-connection allowance, actual sends and
  correlated bot replies per second. These are not multiplied by replica count.
- **Reply latency:** dispatch to the actual reply, not HTTP acknowledgement or
  client round-trip time. Average and histogram p95 include legitimate LLM waits.
  The p95 is an upper bucket boundary at 250 ms resolution; the final bucket
  combines delays of 32 seconds and longer.
- **Backpressure:** healthy-profile expected slow replies, observed slow replies
  across the full backlog, and requests waiting for adaptive admission.
- **Outstanding work** shows pending tracked replies, probe exposure and its budget. Unlisted activities do not occupy pending reply slots. While reply tracking is off, Operations shows acknowledged POSTs separately and marks reply latency as off.
- **Failures:** terminal failure or missing-reply observations per second and
  percentage of classified completions. Excluded ambiguous/retried observations
  appear separately. This is not a count of every HTTP retry attempt.
- **Controller:** recovery mode, latest reason, verified capacity and its
  freshness, consecutive warnings, drain confirmations and upward-probe hold.
- **Decisions:** every winning rate change, including immediate failed-reply
  backoffs, records the previous/next allowance and available pressure evidence.
  Reductions are displayed separately from delivery failures.
- **Fleet:** average and peak pod load, elastic slots, active tasks, bot HTTP
  calls, throttled/retrying tasks, sockets, buffering, RSS and CPU cores. A pod's
  load is its highest capacity ratio, matching `/health/load`; the average is
  the mean across fresh reporting pods. These are capacity samples, not a
  Kubernetes readiness or restart monitor.

Rates, failure fraction and latency use the three most recent complete adaptive
windows (six seconds with defaults), sampled every five seconds. They are
rolling observations, not additive event totals. Cohort learning and HTTP ACK
semantics are unchanged by this instrumentation.

## Scope, storage and freshness

The existing `DISPATCH_PREFIX` separates environments. The API reads shared
connection models directly. A short Redis sampling lease and deterministic
five-second stream IDs prevent duplicate history when APIs run in several pods.
Decision recording runs inside the existing model CAS/terminal-outcome scripts,
so a losing writer cannot record a duplicate decision. The separate telemetry
helper stores a whitelist of numeric/control metadata, never activities,
conversation IDs, bot endpoints or credentials.

Per connection: at most 720 history samples and 300 decision events. Fleet
history also has a 720-sample bound. Streams expire one hour after their last
write; reads filter by the selected 5, 15 or 60 minute window. This is an
operational rolling view, not a long-term monitoring archive. Redis eviction or
restart can remove history according to the existing Redis persistence policy.

Pod entries remain visible for up to 60 seconds; entries older than 15 seconds
are excluded from totals. Missing peer measurements are `null`, never zero.
The shared pending-dispatch counter is taken from the most recent available
sample, never summed across replicas. The controller's observation timestamp
is retained separately from the dashboard's fetch timestamp. Gaps in chart
history are not joined across intervals longer than 15 seconds.

Sampling and the picker are bounded to 500 connections, ordered by handle;
the fleet registry read is bounded to 500 pods. Connection endpoint changes
start a new adaptive identity and consequently a fresh chart. Built-in dummy
responders bypass adaptive dispatch and show an explicit empty state.

`GET /api/dashboard?botId=<id>&minutes=15` uses the existing admin-only JWT
guard and `Cache-Control: no-store`. A signed Direct Line or bot token does not
grant access. History reads are bounded and IDs are resolved through the bot
repository, not interpolated into arbitrary Redis keys. Polling stops while
paused; changing the connection or history window resumes it. Collection
continues without an open browser. Failed collection leaves a visible history
gap and cannot change admission or the learned policy.

## Verification

Tests cover admin/Direct Line/bot token separation, invalid queries, atomic
one-time decision recording, immediate failure accounting, TTL and retention
bounds, concurrent collectors, unchanged model state, weighted latency,
incomplete rollout windows, stale controller timestamps, missing/stale pods and
shared-vs-local aggregation. Integration tests use isolated real Redis.

The UI was checked with a replay of the isolated rollercoaster trace, including
dark/light themes, wide and mobile layouts, connection/empty-state switching,
time windows, pause/resume and keyboard chart inspection. That replay is a
development artifact outside the repository; production never uses sample data.

Final combined validation: 43 backend suites, 400 passing tests and one existing
skip against real Redis and Kafka; eight emulator/schedule tests; backend and
frontend builds, TypeScript and targeted lint. Browser outage testing verified
that failed telemetry reads retain the last samples with an explicit alert and
recover after the API returns. The test Redis and owned runtime processes were
removed after verification; no production deployment was made.

### Fixed mode

Choosing **Fixed** disables automatic adaptation and uses an explicit per-connection
sending rate (default 10 msg/s, range 10–100,000), shared across workers through
Redis with a burst allowance of one. It does not force traffic when demand is low.
Existing deployment endpoint caps, Retry-After/cooldowns and per-conversation
ordering still apply, so achieved throughput can be lower than the configured rate.
With the equilibrium strategy, disabling adaptation now defaults to this 10/s cap
instead of bypassing admission when the deployment endpoint cap is zero. Legacy
strategies retain their deployment-configured limiter. Switching back to Adaptive
preserves learned history. Pending adaptive observations retain their deadlines.
The dashboard mode comes from current configuration even before any traffic, not
from the environment default or an old chart sample.

## Operator policy in 2.2.1

The operator controller displays incoming demand, sending allowance, completed
reply rate, successful-batch rate, dangerous boundary, current mode and decision
reason. Advanced settings include Emergency protection under Recovery. The
default is 120000 ms. Changing it applies to the current interval measured from
the last cut. A healthy operator resumes normal probing after expiry. Limits on
admission, fixed rate, cold start and pending replies are available separately.
Earlier equilibrium-specific overrides remain readable for rollback but do not
control operator transitions. The exact ramp, hold and emergency timings are
listed in [the operator plan](operator-policy-plan.md).
