# Stack deployment: one OBF pod, one container, three roles

The supported deployment unit is the **complete OBF stack**. Each pod runs one container containing a small Node supervisor and three separate Node child processes: API, Kafka dispatch worker and WebSocket gateway. Scaling the Deployment adds complete stacks. No separate worker or gateway pods are required.

## Startup and failure handling

```bash
npm run start:prod
```

This runs scripts/start-stack.cjs. The Docker entrypoint uses exec to run the same script directly with Node, so signals reach the supervisor without an npm or shell wrapper left in between. It also normalizes the container arguments npm run start:prod to that direct Node invocation. Keep the image's default entrypoint and command; remove any old Kubernetes command override that starts dist/src/main.js or npm alone. If a command must be specified, use node scripts/start-stack.cjs directly.

The raw npm-as-container-parent variant was tested and interrupted an active request on SIGTERM. The image entrypoint fixes that packaging issue; overriding Kubernetes command bypasses an image entrypoint, so using npm there would reintroduce it.

The supervisor validates distinct ports and compiled entry points, loads .env.local then .env without overwriting injected environment values, and requires explicit DIRECTLINE_HOST and DIRECTLINE_SOCKET_URL. Production never silently substitutes localhost public URLs. npm run start:local uses the same supervisor with local URL defaults.

If any child exits unexpectedly, even with exit code zero, the supervisor terminates its siblings and exits nonzero. A Deployment's restart policy restarts that container and reruns the default command, starting all three roles again. Other pods remain running. A startup deadline also terminates a stack that never becomes ready. Configure the combined liveness probe below to detect a role that hangs without exiting. [Kubernetes container restart behavior](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/).

On SIGTERM, the supervisor marks the roles draining, stops new user-send admission and new socket upgrades, and waits for this API's pending acknowledgements/HTTP requests within a bounded budget. It then stops the worker while leaving the callback API and gateway alive, followed by the API and gateway. The gateway closes sockets so clients reconnect and replay on another pod. A hard shutdown deadline kills unresponsive children. The container termination grace period must exceed that deadline.

The default startup deadline is 60 seconds; drain delay is 5 seconds; total supervisor shutdown deadline is 45 seconds. Set Kubernetes terminationGracePeriodSeconds to 60. Existing per-conversation FIFO, stable attempt receipts and the Direct Line acknowledgement contract are unchanged.

## Log verbosity

Set `LOG_LEVEL=info` (the code default) for API, worker, gateway and supervisor. Supported thresholds, from most to least verbose, are `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `silent`. Each includes more severe messages; `silent` disables application logger output. Nest `verbose` maps to `trace`, and Nest `log` maps to `info`. Ordinary Nest startup/route `LOG` output is therefore still visible at `info`; use `warn` for a quiet pod that retains warnings and errors. The API prints its original ASCII splash once at startup at `info`, `debug` or `trace`; `warn` and higher (including `silent`) suppress it. Preserve this splash: it is an explicit project requirement.

`PINO_LOGGER=info` is accepted as a scalar-level compatibility alias when `LOG_LEVEL` is unset/empty. Explicit `LOG_LEVEL` wins. Invalid levels fail startup, rather than silently enabling noisy logging. A stack or role that cannot start always writes one `fatal` line, even with `silent`, and fatal Node/runtime diagnostics are outside application filtering. Changes take effect after restart. Build before running the production launcher: its shared logging configuration is compiled with the application.

KafkaJS now inherits the shared threshold (previously it was hard-coded to ERROR). For independent Kafka diagnostics, set the native `KAFKAJS_LOG_LEVEL` override to `DEBUG`, `INFO`, `WARN`, `ERROR` or `NOTHING`. `fatal`/`silent` map to Kafka NOTHING unless explicitly overridden, because KafkaJS has no fatal severity. Supervisor lifecycle events are INFO; unexpected child exits and startup/shutdown deadlines are ERROR. IPC lifecycle notifications remain available regardless of log verbosity.

## Log format and Elastic APM

API, worker, gateway and supervisor write one ECS JSON object per line to stdout (nestjs-pino with `@elastic/ecs-pino-format`), in every environment including local. The one intentional plain-text exception is the API startup splash described above; ordinary application logs remain ECS JSON. Request auto-logging is off: OBF logs events and failures, not every HTTP request. The `Authorization` header, cookies and the `t` stream-token query parameter are redacted wherever a request or URL is logged, and message text is never logged. KafkaJS keeps its own JSON lines.

Every ECS log line carries `service.name` and `service.node.name`. Custom fields live under `obf` (`obf.conversation_id`, `obf.activity_id`, `obf.job_id`, `obf.attempt`), with ECS `event.action`, `event.outcome`, `event.reason` and `http.response.status_code` where they apply.

The Elastic APM agent is loaded first in all three roles. It starts only when `ELASTIC_APM_SERVER_URL` is set; `ELASTIC_APM_ACTIVE=false` still disables it. The agent reads the process environment before Nest boots, so use real environment variables (Deployment, ConfigMap, Secret). The supervisor loads `.env.local` and `.env` first, so those files work with `npm run start:prod` and `npm run start:local`, but not when a role is started on its own.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ELASTIC_APM_SERVER_URL` | unset | APM / Integrations Server URL. Unset means the agent is not started |
| `ELASTIC_APM_SECRET_TOKEN` | unset | APM secret token (or `ELASTIC_APM_API_KEY`). Keep it in a Secret |
| `ELASTIC_APM_SERVICE_NAME` | `open-bot-framework` | One APM service for the whole stack. Also the `service.name` of every ECS log line |
| `ELASTIC_APM_SERVICE_NODE_NAME` | pod hostname | Base node name. The supervisor appends the role, so the roles report as `<name>-api`, `<name>-gateway` and `<name>-worker` |
| `ELASTIC_APM_ENVIRONMENT` | unset | For example `production` |
| `ELASTIC_APM_ACTIVE` | `true` | `false` disables the agent even when a server URL is set |
| `ELASTIC_APM_TRANSACTION_IGNORE_URLS` | `/health*` | Health probes are excluded from transactions. Setting this replaces the default |
| `ELASTIC_APM_TRANSACTION_SAMPLE_RATE` | `1.0` | Lower it in production to cut agent CPU overhead |

Any other [`ELASTIC_APM_*` option](https://www.elastic.co/guide/en/apm/agent/nodejs/current/configuration.html) works the same way.

With the agent running, each log line also carries `trace.id`, `transaction.id` and `span.id`. A user message is one trace: the webchat `POST` in the API, the Kafka send, a `Bot delivery` transaction in the worker (joined through the `traceparent` Kafka header) and the HTTP call to the bot, with their logs and errors attached.

What is reported, and at which level:

| Event | Level | APM error |
| --- | --- | --- |
| Delivery ends without the bot's acknowledgement (rejected, uncertain, expired) | `error`, once per message, in the worker | yes |
| Bot delivery `502` returned to the client | `error` with `event.reason`, in the API | yes |
| Any other `5xx` | `error` with the underlying cause | yes |
| `503` sent on purpose to shed load (dispatch or queue at capacity) | `warn` | yes |
| `503` from a draining pod (every deploy) | `info` | yes |
| Kafka consumer crash, unparseable record, scheduling failure | `error` | yes |
| A role or the stack fails to start | `fatal` | yes (roles) |
| Bot delivery attempt failed and will be retried | `info` | no |
| Redis unavailable while a record is retried | `warn` once per record, then `debug` | no |
| Readiness check goes down / recovers | `warn` / `info`, on change only | no |
| Client-side socket closes, refused stream credentials | `debug` | no |
| `4xx` responses | `trace` | no |

Retries are routine under at-least-once delivery, so they are not errors. A delivery that finally fails breaks that promise and is always an error.

### Kafka heartbeat rebalance messages

`The group is rebalancing, so a rejoin is needed` is a Kafka protocol response, often seen during pod startup, shutdown or scaling. KafkaJS 2.2.4 handles this response by rejoining the group. OBF clears its previous partition progress on the subsequent GROUP_JOIN; existing receipt/ownership protections still apply. The ERROR entry alone does not establish a failed send or lost message. It remains at KafkaJS's original severity; it is not suppressed or relabelled by this change.

At INFO, KafkaJS also reports successful group joins, which helps correlate the error with recovery. Repeated rebalances without membership changes need investigation: correlate pod restarts/rollouts, CPU throttling or event-loop stalls, broker/network problems, session timeouts and send failures. Check all replicas use the same topic/group for this environment and that unrelated deployments do not share the group. Do not change group IDs or partition counts to silence the warning. [KafkaJS rebalance FAQ](https://kafka.js.org/docs/faq#what-does-it-mean-to-get-rebalance_in_progress-errors).

## Ports and health endpoints

Only the API and WebSocket ports need Services/Ingress routing:

| Port | Purpose | Binding under the supervisor |
| --- | --- | --- |
| 1986 | REST, callbacks, combined health and metrics | BIND_HOST, default 0.0.0.0 |
| 1992 | WebSocket connections | Gateway listener |
| 1987 | Gateway internal health | 127.0.0.1 only |
| 1988 | Worker internal health | 127.0.0.1 only |

All following paths use the **API port 1986**:

| Path | Meaning | HTTP behavior |
| --- | --- | --- |
| /health | Legacy API-process liveness only | 200 while the API responds |
| /health/live | Combined process responsiveness | 503 if worker/gateway does not respond; does not fail solely because Redis/Kafka/DB is unavailable |
| /health/ready | API dependencies and both peer roles ready | 503 during startup, dependency failure or drain; capacity alone does not fail readiness |
| /health/load | Combined pod load as JSON | 200 even when full/degraded; inspect status, ready and metricsAvailable |
| /health/metrics | Prometheus text exposition | 200; unavailable capacity samples are omitted, never fabricated as zero |
| /health/admission | Optional capacity-aware load-balancer probe | 503 when full, unready or draining |

**Change an existing load balancer that expects /health/load to return 503 at capacity to /health/admission.** Do not use admission as a Kubernetes liveness/readiness probe: a busy healthy pod must not be restarted or removed from all Services merely because it reaches a capacity reference.

The JSON response contains sockets/maxSockets, bufferedBytes, loadPercent, per-role process CPU/RSS and role-specific counts, plus shared dispatch backlog information. For example, a pod can return status=full, ready=true, loadPercent=100, and HTTP 200. If a peer is unavailable, its role is null and loadPercent is null; known counts remain available. Treat null as unknown, not zero.

loadPercent is 100 times the largest of these local ratios:

- API non-health HTTP requests in flight / API_INFLIGHT_CAPACITY;
- API waiting Direct Line sends / DISPATCH_MAX_PENDING;
- gateway sockets / MAX_WS_CONNECTIONS, when configured;
- gateway queued bytes / its aggregate buffer bound;
- worker active scheduled conversation tasks / DISPATCH_CONCURRENCY;
- worker pending scheduled tasks / DISPATCH_BUFFER_SIZE.

API_INFLIGHT_CAPACITY is a **scaling reference**, not a new hard HTTP limit. Active worker tasks can include waiting for conversation ownership; activeBotRequests separately counts actual bot HTTP calls. These counts do not claim to measure broker-wide Kafka lag.

The global dispatch count is shared across pods: **use max, not sum**, when aggregating obf_dispatch_pending_global. earliestDeadlineRequestAgeMs is the age of the pending send with the earliest deadline, not Kafka consumer lag and not necessarily the oldest record when deadlines differ. Shared metrics are kept separate from the per-pod load percentage.

## Kubernetes template changes

Keep the existing Deployment and both public Service ports. The following is the relevant pod-template shape; substitute your existing image, ConfigMap and Secret names, and retain your placement/resource policies:

```yaml
spec:
  replicas: 3
  template:
    spec:
      terminationGracePeriodSeconds: 60
      containers:
        - name: open-bot-framework
          image: YOUR_IMAGE:TAG
          # No command override: image default starts the entire stack.
          envFrom:
            - configMapRef:
                name: YOUR_EXISTING_CONFIG_MAP
            - secretRef:
                name: YOUR_EXISTING_SECRET
          ports:
            - name: http
              containerPort: 1986
            - name: websocket
              containerPort: 1992
          startupProbe:
            httpGet: { path: /health/ready, port: http }
            periodSeconds: 5
            timeoutSeconds: 3
            failureThreshold: 12
          readinessProbe:
            httpGet: { path: /health/ready, port: http }
            periodSeconds: 5
            timeoutSeconds: 3
            failureThreshold: 2
          livenessProbe:
            httpGet: { path: /health/live, port: http }
            periodSeconds: 10
            timeoutSeconds: 3
            failureThreshold: 3
```

Budget container CPU/memory for **all three roles plus the supervisor**, rather than giving each process the old pod budget. The local Docker smoke test validates packaging and failure handling, not the production container resource ceiling.

## Autoscaling

Scrape /health/metrics from **each pod**, retaining namespace and pod labels. Never scrape a public load-balanced URL as though it represents every pod. Use the existing metrics infrastructure if available. HPA requires a custom-metrics adapter; the application endpoint alone does not install or activate autoscaling. [HPA custom metrics](https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/).

With Prometheus Adapter, a rule of this shape exposes the per-pod metric; adapt selectors to the existing scrape configuration:

```yaml
rules:
  - seriesQuery: 'obf_stack_load_percent{namespace!="",pod!=""}'
    resources:
      overrides:
        namespace: { resource: namespace }
        pod: { resource: pod }
    name:
      matches: '^obf_stack_load_percent$'
      as: obf_stack_load_percent
    metricsQuery: 'max(<<.Series>>{<<.LabelMatchers>>}) by (<<.GroupBy>>)'
```

Do not zero-fill missing samples. Validate the metric in custom.metrics.k8s.io before enabling HPA. [Prometheus Adapter configuration](https://github.com/kubernetes-sigs/prometheus-adapter/blob/master/docs/config.md).

An initial HPA policy for the 3,000 messages/minute target:

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: open-bot-framework
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: open-bot-framework
  minReplicas: 3
  maxReplicas: 6  # Example operational budget; size for your cluster.
  metrics:
    - type: Pods
      pods:
        metric:
          name: obf_stack_load_percent
        target:
          type: AverageValue
          averageValue: "70"
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0
      policies:
        - type: Pods
          value: 1
          periodSeconds: 30
    scaleDown:
      stabilizationWindowSeconds: 300
      policies:
        - type: Pods
          value: 1
          periodSeconds: 120
```

This is a proposed starting policy, not a deployed or production-tuned HPA. Keep independent CPU/memory and shared queue-age alerts; the local load ratio is not a measurement of every bottleneck. New gateways take new/reconnecting sockets; existing sockets are not moved during scale-up. Kafka rebalances workers automatically within the shared group. Scale-down closes affected sockets and relies on normal reconnect/replay.

## Configuration additions

Start from the root [.env.example](../.env.example), which lists every setting, and supply real credentials and public URLs from your secret store. In addition to Kafka settings, the supervisor uses:

```dotenv
API_PORT=1986
GATEWAY_HEALTH_PORT=1987
WORKER_HEALTH_PORT=1988
SOCKET_PORT=1992
MAX_WS_CONNECTIONS=600
API_INFLIGHT_CAPACITY=512
STACK_HEALTH_TIMEOUT_MS=1000
STACK_STARTUP_TIMEOUT_MS=60000
STACK_DRAIN_MS=5000
STACK_SHUTDOWN_TIMEOUT_MS=45000
```

The launcher sets OBF_STACK_MODE and OBF_SUPERVISED internally; do not override them in the Deployment. Production requires DIRECTLINE_HOST and DIRECTLINE_SOCKET_URL. Kafka/Redis/JWT settings stay shared across every replica. SQL migrations are unchanged.

## Verification

The packaged image was tested with real local PostgreSQL, Redis and Kafka, the emulated bot and Microsoft DirectLineJS. Checks include exact acknowledgement/error behavior, aggregate load at the socket cap, admission versus readiness, a SIGSTOP/SIGCONT worker hang, and SIGTERM during an active send that still receives its acknowledgement before shutdown. Launcher tests separately cover child death, forced shutdown, missing production URLs and port collisions.

This repository does not install Kubernetes resources or enable an HPA. Apply the pod, probe and metrics configuration in your own manifests and validate it in a staging environment before production.
