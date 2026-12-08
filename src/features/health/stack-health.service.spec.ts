import { ConfigService } from '@nestjs/config';
import { DispatchHealthService } from '../dispatch/dispatch-health.service';
import { ProcessLoadService } from './process-load.service';
import { StackHealthService } from './stack-health.service';

describe('whole-pod load aggregation', () => {
    let processLoad: ProcessLoadService;
    let stack: StackHealthService;
    let fetchMock: jest.SpyInstance;
    let missingWorker: boolean;
    let workerReady: boolean;
    const config = new ConfigService({ OBF_STACK_MODE: '1', API_INFLIGHT_CAPACITY: '10' });
    const gateway = {
        role: 'gateway',
        status: 'full',
        sampledAt: 'now',
        process: { rssBytes: 123 },
        gateway: { sockets: 600, maxSockets: 600, bufferedBytes: 100, maxBufferedBytes: 10000 }
    };
    const worker = {
        role: 'worker',
        status: 'ok',
        sampledAt: 'now',
        process: { rssBytes: 456 },
        worker: {
            activeTasks: 5,
            activeBotRequests: 4,
            concurrency: 256,
            pendingTasks: 6,
            queuedTasks: 1,
            bufferCapacity: 1024,
            oldestScheduledAgeMs: 200
        }
    };
    beforeEach(() => {
        missingWorker = false;
        workerReady = true;
        processLoad = new ProcessLoadService(config);
        const dispatch = new DispatchHealthService();
        dispatch.apiLoad = () => ({ waitingSends: 4, maxWaitingSends: 4096 });
        dispatch.globalLoad = () =>
            Promise.resolve({ pending: 25, maxPending: 4096, earliestDeadlineRequestAgeMs: 4000 });
        stack = new StackHealthService(config, processLoad, dispatch);
        fetchMock = jest.spyOn(global, 'fetch').mockImplementation(input => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            const isWorker = url.includes(':1988/');
            if (isWorker && missingWorker) return Promise.reject(new Error('peer unavailable'));
            if (url.endsWith('/ready'))
                return Promise.resolve(new Response('{}', { status: isWorker && !workerReady ? 503 : 200 }));
            return Promise.resolve(
                new Response(JSON.stringify(isWorker ? worker : gateway), { status: isWorker ? 200 : 503 })
            );
        });
    });
    afterEach(() => {
        fetchMock.mockRestore();
        processLoad.onModuleDestroy();
    });

    it('reports the gateway in this pod even when its load endpoint returns 503 at capacity', async () => {
        const sample = await stack.load(true, false);
        expect(sample).toMatchObject({
            scope: 'pod',
            ready: true,
            status: 'full',
            sockets: 600,
            loadPercent: 100,
            roles: { worker: { worker: { activeBotRequests: 4 } } },
            global: { scope: 'shared', dispatch: { pending: 25 } }
        });
        expect(fetchMock.mock.calls.every(([url]) => String(url).startsWith('http://127.0.0.1:'))).toBe(true);
    });

    it('omits a capacity metric when a peer is unavailable instead of reporting idle capacity', async () => {
        missingWorker = true;
        const sample = await stack.load(true, false);
        expect(sample).toMatchObject({
            ready: false,
            metricsAvailable: false,
            loadPercent: null,
            status: 'unavailable',
            sockets: 600,
            roles: { worker: null }
        });
        expect(stack.prometheus(sample)).not.toContain('obf_stack_load_percent');
        expect(stack.prometheus(sample)).toContain('obf_stack_metrics_available 0');
    });

    it('exposes rate waiting separately from active bot calls and labels overloads as a counter', async () => {
        const sample = await stack.load(true, false);
        Object.assign(sample.roles.worker!.worker!, {
            rateLimitedTasks: 3,
            endpointRatePerSecond: 10,
            endpointBurst: 1,
            overloadResponses: 2,
            retryAttempts: 7,
            retryingTasks: 2
        });
        const metrics = stack.prometheus(sample);
        expect(metrics).toContain('obf_worker_rate_limited_tasks 3');
        expect(metrics).toContain('obf_bot_endpoint_rate_per_second 10');
        expect(metrics).toContain('obf_bot_endpoint_burst 1');
        expect(metrics).toContain('# TYPE obf_bot_overload_responses_total counter');
        expect(metrics).toContain('obf_bot_overload_responses_total 2');
        expect(metrics).toContain('# TYPE obf_bot_delivery_retries_total counter');
        expect(metrics).toContain('obf_bot_delivery_retries_total 7');
        expect(metrics).toContain('obf_worker_retrying_tasks 2');
    });

    it('does not treat a worker dependency failure as ready', async () => {
        workerReady = false;
        expect(await stack.peersReady()).toEqual({ gateway: 'ok', worker: 'down' });
    });

    it('publishes the shared backlog separately rather than adding it to local utilization', async () => {
        const sample = await stack.load(true, false);
        const metrics = stack.prometheus(sample);
        expect(metrics).toContain('obf_dispatch_pending_global 25');
        expect(metrics).toContain('obf_worker_active_tasks 5');
        expect(metrics).toContain('obf_sockets 600');
        expect(metrics).not.toContain('127.0.0.1');
    });

    it('remains unready while draining without discarding known numeric samples', async () => {
        const sample = await stack.load(true, true);
        expect(sample).toMatchObject({ ready: false, status: 'draining', sockets: 600 });
    });

    it('balances HTTP start/finish accounting when both finish and close fire', () => {
        const finish = processLoad.beginRequest();
        expect(processLoad.snapshot().requestsInFlight).toBe(1);
        finish();
        finish();
        expect(processLoad.snapshot().requestsInFlight).toBe(0);
    });
});
