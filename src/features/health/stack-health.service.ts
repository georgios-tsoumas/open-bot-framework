import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DispatchHealthService } from '../dispatch/dispatch-health.service';
import { positiveInteger } from '../directline/socket-limits';
import { ProcessLoadService } from './process-load.service';

type PeerLoad = {
    role: string;
    status: string;
    sampledAt: string;
    process: ReturnType<ProcessLoadService['snapshot']>;
    gateway?: { sockets: number; maxSockets: number | null; bufferedBytes: number; maxBufferedBytes: number | null };
    worker?: {
        activeTasks: number;
        activeBotRequests: number;
        queuedTasks: number;
        pendingTasks: number;
        concurrency: number;
        bufferCapacity: number;
        oldestScheduledAgeMs: number;
        rateLimitedTasks?: number;
        endpointRatePerSecond?: number;
        endpointBurst?: number;
        overloadResponses?: number;
        retryAttempts?: number;
        retryingTasks?: number;
        adaptiveEnabled?: boolean;
        adaptiveConnections?: Array<{
            connection: string;
            rate: number;
            replyMs: number;
            updates: number;
            successes: number;
            failures: number;
            skipped: number;
            cells: number;
            reason: string;
            lastHealthyRate?: number;
            lastHealthyReplyMs?: number;
        }>;
        minimumConcurrency?: number;
        maximumConcurrency?: number;
        capacityLimited?: boolean;
    };
};
const ratio = (value: number, capacity: number | null) => (capacity ? value / capacity : 0);

/** Aggregates only this pod's loopback peers. No load-balanced requests or new Redis clients. */
@Injectable()
export class StackHealthService {
    readonly enabled: boolean;
    private readonly timeoutMs: number;
    private readonly ports: Record<'gateway' | 'worker', number>;

    constructor(
        config: ConfigService,
        private readonly processLoad: ProcessLoadService,
        @Optional() private readonly dispatch?: DispatchHealthService
    ) {
        this.enabled = config.get<string>('OBF_STACK_MODE') === '1';
        this.timeoutMs = positiveInteger(config, 'STACK_HEALTH_TIMEOUT_MS', 1000);
        this.ports = {
            gateway: positiveInteger(config, 'GATEWAY_HEALTH_PORT', 1987),
            worker: positiveInteger(config, 'WORKER_HEALTH_PORT', 1988)
        };
    }

    private async fetchPeer(role: 'gateway' | 'worker', path: string) {
        return fetch(`http://127.0.0.1:${this.ports[role]}/health${path}`, {
            signal: AbortSignal.timeout(this.timeoutMs),
            redirect: 'error'
        });
    }

    async peersReady(path = '/ready') {
        const [gateway, worker] = await Promise.all(
            ['gateway', 'worker'].map(async (role: 'gateway' | 'worker') => {
                try {
                    return (await this.fetchPeer(role, path)).ok;
                } catch {
                    return false;
                }
            })
        );
        return {
            gateway: gateway ? ('ok' as const) : ('down' as const),
            worker: worker ? ('ok' as const) : ('down' as const)
        };
    }

    private async peerLoad(role: 'gateway' | 'worker'): Promise<PeerLoad | null> {
        try {
            const response = await this.fetchPeer(role, '/load');
            const value = (await response.json()) as PeerLoad;
            if (value.role !== role || !value.process || !['ok', 'full', 'unavailable'].includes(value.status))
                return null;
            const required =
                role === 'gateway'
                    ? [value.gateway?.sockets, value.gateway?.bufferedBytes]
                    : [
                          value.worker?.activeTasks,
                          value.worker?.concurrency,
                          value.worker?.pendingTasks,
                          value.worker?.bufferCapacity
                      ];
            if (!required.every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)) return null;
            return value;
        } catch {
            return null;
        }
    }

    async load(apiReady: boolean, draining: boolean) {
        const globalRead = this.dispatch?.globalLoad;
        let timer: NodeJS.Timeout | undefined;
        const globalPromise = globalRead
            ? Promise.race([
                  globalRead(),
                  new Promise<never>((_, reject) => {
                      timer = setTimeout(() => reject(new Error('Load sample timeout')), this.timeoutMs);
                  })
              ])
                  .catch(() => null)
                  .finally(() => clearTimeout(timer))
            : Promise.resolve(null);
        const [gateway, worker, global] = await Promise.all([
            this.peerLoad('gateway'),
            this.peerLoad('worker'),
            globalPromise
        ]);
        const api = { process: this.processLoad.snapshot(), ...this.dispatch?.apiLoad?.() };
        const metricsAvailable = !!gateway && !!worker;
        const ready =
            apiReady &&
            !!gateway &&
            ['ok', 'full'].includes(gateway.status) &&
            !!worker &&
            ['ok', 'full'].includes(worker.status) &&
            !draining;
        const utilization =
            metricsAvailable && ready
                ? Math.max(
                      ratio(api.process.requestsInFlight, api.process.requestCapacity),
                      ratio(api.waitingSends ?? 0, api.maxWaitingSends ?? null),
                      ratio(gateway.gateway!.sockets, gateway.gateway!.maxSockets),
                      ratio(gateway.gateway!.bufferedBytes, gateway.gateway!.maxBufferedBytes),
                      ratio(worker.worker!.activeTasks, worker.worker!.concurrency),
                      ratio(worker.worker!.pendingTasks, worker.worker!.bufferCapacity)
                  )
                : null;
        return {
            scope: 'pod',
            sampledAt: new Date().toISOString(),
            ready,
            metricsAvailable,
            status: draining ? 'draining' : !ready ? 'unavailable' : (utilization ?? 0) >= 1 ? 'full' : 'ok',
            loadPercent: utilization === null ? null : Math.round(utilization * 10000) / 100,
            sockets: gateway?.gateway?.sockets ?? null,
            maxSockets: gateway?.gateway?.maxSockets ?? null,
            bufferedBytes: gateway?.gateway?.bufferedBytes ?? null,
            roles: { api, gateway, worker },
            global: { scope: 'shared', metricsAvailable: global !== null, dispatch: global }
        };
    }

    prometheus(snapshot: Awaited<ReturnType<StackHealthService['load']>>) {
        const lines: string[] = [];
        const gauge = (name: string, value: number | null | undefined, help: string) => {
            if (value === null || value === undefined || !Number.isFinite(value)) return;
            lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${value}`);
        };
        gauge('obf_stack_ready', Number(snapshot.ready), 'Whether all roles and dependencies are ready.');
        gauge(
            'obf_stack_metrics_available',
            Number(snapshot.metricsAvailable),
            'Whether all local role load samples are available.'
        );
        gauge(
            'obf_stack_load_percent',
            snapshot.loadPercent,
            'Maximum local capacity utilization in percent. Missing when a role sample is unavailable.'
        );
        gauge('obf_sockets', snapshot.sockets, 'Open WebSocket transports on this pod.');
        gauge('obf_socket_buffered_bytes', snapshot.bufferedBytes, 'Queued WebSocket bytes on this pod.');
        gauge(
            'obf_api_requests_in_flight',
            snapshot.roles.api.process.requestsInFlight,
            'Non-health HTTP requests in flight on this pod.'
        );
        gauge(
            'obf_api_waiting_sends',
            snapshot.roles.api.waitingSends,
            'Direct Line sends awaiting bot acknowledgement on this pod.'
        );
        gauge(
            'obf_worker_active_tasks',
            snapshot.roles.worker?.worker?.activeTasks,
            'Active scheduled conversation tasks on this pod.'
        );
        gauge(
            'obf_worker_active_bot_requests',
            snapshot.roles.worker?.worker?.activeBotRequests,
            'Active bot HTTP calls on this pod.'
        );
        gauge(
            'obf_worker_queued_tasks',
            snapshot.roles.worker?.worker?.queuedTasks,
            'Scheduled tasks waiting for a worker slot on this pod.'
        );
        gauge(
            'obf_worker_rate_limited_tasks',
            snapshot.roles.worker?.worker?.rateLimitedTasks,
            'Local tasks waiting for the shared endpoint rate budget or overload cooldown.'
        );
        gauge(
            'obf_bot_endpoint_rate_per_second',
            snapshot.roles.worker?.worker?.endpointRatePerSecond,
            'Configured shared rate per endpoint, not per pod. Zero disables the rate cap.'
        );
        gauge(
            'obf_bot_endpoint_burst',
            snapshot.roles.worker?.worker?.endpointBurst,
            'Configured shared token-bucket capacity per endpoint, not per pod.'
        );
        const worker = snapshot.roles.worker?.worker;
        gauge(
            'obf_worker_retrying_tasks',
            worker?.retryingTasks,
            'Conversation heads currently waiting for retry backoff.'
        );
        if (typeof worker?.retryAttempts === 'number' && Number.isFinite(worker.retryAttempts))
            lines.push(
                '# HELP obf_bot_delivery_retries_total Additional bot HTTP attempts made by this worker.',
                '# TYPE obf_bot_delivery_retries_total counter',
                `obf_bot_delivery_retries_total ${worker.retryAttempts}`
            );
        gauge('obf_worker_minimum_concurrency', worker?.minimumConcurrency, 'Configured worker-slot floor.');
        gauge('obf_worker_maximum_concurrency', worker?.maximumConcurrency, 'Configured worker-slot safety ceiling.');
        gauge('obf_worker_concurrency', worker?.concurrency, 'Current worker-slot allowance.');
        gauge(
            'obf_worker_capacity_limited',
            worker?.capacityLimited === undefined ? undefined : Number(worker.capacityLimited),
            'Worker growth blocked by local resources or the concurrency ceiling.'
        );
        gauge(
            'obf_bot_adaptive_enabled',
            worker?.adaptiveEnabled === undefined ? undefined : Number(worker.adaptiveEnabled),
            'Whether actual-reply adaptive pacing is enabled.'
        );
        const overloads = snapshot.roles.worker?.worker?.overloadResponses;
        if (typeof overloads === 'number' && Number.isFinite(overloads))
            lines.push(
                '# HELP obf_bot_overload_responses_total Bot 429/503 responses observed by this worker.',
                '# TYPE obf_bot_overload_responses_total counter',
                `obf_bot_overload_responses_total ${overloads}`
            );
        gauge(
            'obf_dispatch_pending_global',
            snapshot.global.dispatch?.pending,
            'Shared pending dispatch count. Aggregate with max, never sum across pods.'
        );
        gauge(
            'obf_dispatch_earliest_deadline_request_age_ms_global',
            snapshot.global.dispatch?.earliestDeadlineRequestAgeMs,
            'Age of the shared earliest-deadline pending send in milliseconds.'
        );
        for (const [name, field, help] of [
            ['obf_process_rss_bytes', 'rssBytes', 'Resident memory per role in bytes.'],
            ['obf_process_cpu_cores', 'cpuCores', 'CPU cores used per role over the last sample interval.']
        ] as const) {
            lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
            for (const role of ['api', 'gateway', 'worker'] as const) {
                const value = snapshot.roles[role]?.process?.[field];
                if (typeof value === 'number' && Number.isFinite(value)) lines.push(`${name}{role="${role}"} ${value}`);
            }
        }
        return lines.join('\n') + '\n';
    }
}
