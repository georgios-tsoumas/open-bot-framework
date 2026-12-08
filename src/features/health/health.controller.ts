import { Controller, Get, Inject, Res, Optional } from '@nestjs/common';
import { FastifyReply } from 'fastify';
import Redis from 'ioredis';
import { DataSource } from 'typeorm';
import { REDIS_CLIENT, REDIS_SUBSCRIBER } from '../redis/redis.constants';
import { DrainStateService } from './drain-state.service';
import { SocketLoadService } from './socket-load.service';
import { DispatchHealthService } from '../dispatch/dispatch-health.service';
import { StackHealthService } from './stack-health.service';
import { ReadinessLog } from './readiness-log';

const CHECK_TIMEOUT_MS = 1000;

type CheckResult = 'ok' | 'down';

type Checks = {
    redis: CheckResult;
    subscriber: CheckResult;
    db: CheckResult;
    dispatch?: CheckResult;
    gateway?: CheckResult;
    worker?: CheckResult;
};

interface ReadinessResponse {
    status: 'ok' | 'fail' | 'draining';
    checks?: Checks;
}

interface LoadResponse {
    status: 'ok' | 'fail' | 'full' | 'draining';
    checks?: Checks;
    sockets?: number;
    maxSockets?: number | null;
    bufferedBytes?: number;
    counters?: Record<string, number>;
}

/** Resolves 'ok' if the check finishes in time, 'down' if it throws or times out. */
async function probe(check: () => Promise<unknown>): Promise<CheckResult> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), CHECK_TIMEOUT_MS);
    });
    try {
        await Promise.race([check(), timeout]);
        return 'ok';
    } catch {
        return 'down';
    } finally {
        clearTimeout(timer);
    }
}

@Controller('health')
export class HealthController {
    private readonly readiness = new ReadinessLog();

    constructor(
        @Inject(REDIS_CLIENT) private readonly redis: Redis,
        @Inject(REDIS_SUBSCRIBER) private readonly subscriber: Redis,
        private readonly dataSource: DataSource,
        private readonly drainState: DrainStateService,
        private readonly socketLoad: SocketLoadService,
        @Optional() private readonly dispatchHealth?: DispatchHealthService,
        @Optional() private readonly stack?: StackHealthService
    ) {}

    /**
     * GET /health
     * Liveness probe. Returns 200 while the process serves HTTP. Does not check DB, Redis, or the WebSocket server.
     */
    @Get()
    check(): { status: string } {
        return { status: 'ok' };
    }

    /** Process liveness across all local roles; dependency outages belong to readiness. */
    @Get('live')
    async live(@Res({ passthrough: true }) reply: FastifyReply) {
        const checks = this.stack?.enabled ? await this.stack.peersReady('') : {};
        const healthy = Object.values(checks).every(value => value === 'ok');
        reply.status(healthy ? 200 : 503);
        return { status: healthy ? 'ok' : 'fail', checks };
    }

    /**
     * GET /health/ready
     * Readiness probe. 200 when Redis (commands and subscriber) and the DB answer, 503 otherwise or
     * while the pod drains for shutdown. Deliberately has no load-based checks.
     */
    @Get('ready')
    async ready(@Res({ passthrough: true }) reply: FastifyReply): Promise<ReadinessResponse> {
        if (this.drainState.isDraining()) {
            reply.status(503);
            return { status: 'draining' };
        }
        const checks = await this.runChecks();
        if (this.stack?.enabled) {
            const peers = await this.stack.peersReady();
            this.readiness.record(peers);
            Object.assign(checks, peers);
        }
        const healthy = Object.values(checks).every(result => result === 'ok');
        reply.status(healthy ? 200 : 503);
        return { status: healthy ? 'ok' : 'fail', checks };
    }

    /**
     * GET /health/load
     * Load balancer probe. 503 while draining, when a readiness check fails, or once open sockets reach
     * MAX_WS_CONNECTIONS, so the LB sends new traffic elsewhere. k8s keeps using /health/ready, so a
     * full pod is not treated as unhealthy. The gateway also enforces admission locally.
     */
    @Get('load')
    async load(
        @Res({ passthrough: true }) reply: FastifyReply
    ): Promise<LoadResponse | Awaited<ReturnType<StackHealthService['load']>>> {
        if (this.stack?.enabled) {
            const checks = await this.runChecks();
            reply.status(200);
            return this.stack.load(
                Object.values(checks).every(value => value === 'ok'),
                this.drainState.isDraining()
            );
        }
        if (this.drainState.isDraining()) {
            reply.status(503);
            return { status: 'draining' };
        }
        const checks = await this.runChecks();
        const healthy = Object.values(checks).every(result => result === 'ok');
        const status = !healthy ? 'fail' : this.socketLoad.isFull() ? 'full' : 'ok';
        reply.status(status === 'ok' ? 200 : 503);
        return {
            status,
            checks,
            sockets: this.socketLoad.count(),
            maxSockets: this.socketLoad.maxSockets,
            ...this.socketLoad.metrics()
        };
    }

    /** Numeric samples remain scrapeable at capacity; missing role metrics are omitted, never zeroed. */
    @Get('metrics')
    async metrics(@Res({ passthrough: true }) reply: FastifyReply) {
        if (!this.stack?.enabled) {
            reply.status(404);
            return { error: 'Whole-stack metrics require the production launcher' };
        }
        const checks = await this.runChecks();
        const snapshot = await this.stack.load(
            Object.values(checks).every(value => value === 'ok'),
            this.drainState.isDraining()
        );
        reply.status(200).type('text/plain; version=0.0.4; charset=utf-8');
        return this.stack.prometheus(snapshot);
    }

    @Get('admission')
    async admission(@Res({ passthrough: true }) reply: FastifyReply) {
        const snapshot = await this.load(reply);
        reply.status(snapshot.status === 'ok' ? 200 : 503);
        return snapshot;
    }

    /** Runs the Redis, subscriber and DB checks shared by readiness and load. */
    private async runChecks(): Promise<Checks> {
        const [redis, db] = await Promise.all([
            probe(() => this.redis.ping()),
            probe(() => this.dataSource.query('SELECT 1'))
        ]);
        const subscriber: CheckResult = this.subscriber.status === 'ready' ? 'ok' : 'down';
        const checks = {
            redis,
            subscriber,
            db,
            ...(this.dispatchHealth
                ? { dispatch: this.dispatchHealth.ready() ? ('ok' as const) : ('down' as const) }
                : {})
        };
        // A draining pod is expected to lose its dependencies; only unplanned changes are logged.
        if (!this.drainState.isDraining()) this.readiness.record(checks);
        return checks;
    }
}
