import { Inject, Injectable, OnModuleDestroy, OnModuleInit, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { hostname } from 'os';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { OpenBot } from '../../entities/openbot.entity';
import { REDIS_CLIENT } from '../redis/redis.constants';
import { AdaptiveDelivery } from '../dispatch/adaptive-delivery';
import { tracksReplies } from '../dispatch/adaptive-tuning';
import { AdaptiveModel } from '../dispatch/adaptive-policy';
import { StackHealthService } from '../health/stack-health.service';
import { DrainStateService } from '../health/drain-state.service';
import { connectionSample, fleetSample, Point, PodSample, podSample } from './dashboard-metrics';

const TTL = 3600000;
const LIMIT = 720;
type Entry = [string, string[]];
export const decodeHistory = <T>(entries: Entry[]): T[] => entries.map(([, fields]) => JSON.parse(fields[1]) as T);

/** Five-second bounded telemetry on existing Redis. No polling depends on an open browser. */
@Injectable()
export class DashboardService implements OnModuleInit, OnModuleDestroy {
    private readonly root: string;
    private readonly adaptive: AdaptiveDelivery;
    private readonly pod = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    private timer?: NodeJS.Timeout;
    private sampling = false;
    private stopped = false;
    private cachedBots?: { at: number; values: OpenBot[] };

    constructor(
        @Inject(REDIS_CLIENT) private readonly redis: Redis,
        @InjectRepository(OpenBot) private readonly bots: Repository<OpenBot>,
        config: ConfigService,
        private readonly stack: StackHealthService,
        private readonly drain: DrainStateService
    ) {
        const prefix = String(config.get('DISPATCH_PREFIX') || 'obf-v2-kafka');
        this.root = `${prefix}:dashboard:v1`;
        this.adaptive = new AdaptiveDelivery(redis, config, prefix);
    }

    onModuleInit() {
        this.timer = setInterval(() => void this.sample().catch(() => undefined), 5000);
        this.timer.unref();
        void this.sample().catch(() => undefined);
    }
    onModuleDestroy() {
        this.stopped = true;
        clearInterval(this.timer);
    }

    private async connections() {
        if (!this.cachedBots || Date.now() - this.cachedBots.at > 10000)
            this.cachedBots = {
                at: Date.now(),
                values: await this.bots.find({
                    select: { id: true, handle: true, endpoint: true, useDummyEndpoint: true },
                    order: { handle: 'ASC' },
                    take: 500
                })
            };
        return this.cachedBots.values;
    }
    private base(bot: OpenBot) {
        try {
            return this.adaptive.key({ botConnectionId: bot.id, endpoint: bot.endpoint });
        } catch {
            return undefined;
        }
    }
    private async append(key: string, point: Point) {
        await this.redis
            .multi()
            .xadd(key, 'MAXLEN', LIMIT, `${Math.floor(point.at / 5000) * 5000}-0`, 'data', JSON.stringify(point))
            .pexpire(key, TTL)
            .exec();
    }
    private async pods(): Promise<PodSample[]> {
        const now = Date.now();
        await this.redis.zremrangebyscore(`${this.root}:pods`, '-inf', now - 60000);
        const keys = await this.redis.zrange(`${this.root}:pods`, 0, 499);
        if (!keys.length) return [];
        return (await this.redis.mget(...keys)).filter((v): v is string => !!v).map(v => JSON.parse(v) as PodSample);
    }
    async sample() {
        if (this.sampling || this.stopped || this.redis.status !== 'ready') return;
        this.sampling = true;
        try {
            if (this.stack.enabled) {
                // This is a capacity sample, not a substitute for Kubernetes readiness.
                const load = await this.stack.load(true, this.drain.isDraining());
                const point = podSample(this.pod, load);
                const key = `${this.root}:pod:${this.pod}`;
                await this.redis
                    .multi()
                    .set(key, JSON.stringify(point), 'PX', 60000)
                    .zadd(`${this.root}:pods`, point.at, key)
                    .pexpire(`${this.root}:pods`, 60000)
                    .exec();
            }
            if (await this.redis.set(`${this.root}:sample-lock`, '1', 'PX', 4500, 'NX')) {
                await this.append(`${this.root}:fleet`, fleetSample(await this.pods(), Date.now()));
                {
                    for (const bot of await this.connections()) {
                        if (this.stopped || bot.useDummyEndpoint) continue;
                        const base = this.base(bot);
                        if (!base) continue;
                        const raw = await this.redis.get(`${base}:model`);
                        if (!raw) continue;
                        const now = Date.now();
                        const epoch = Math.floor(now / this.adaptive.windowMs);
                        const pipe = this.redis.pipeline();
                        for (let i = 1; i <= 3; i++) pipe.hgetall(`${base}:signal:${epoch - i}`);
                        pipe.zcard(`${base}:pending`).zcard(`${base}:admission`);
                        const values = await pipe.exec();
                        if (!values || values.some(([error]) => error)) continue;
                        const point = connectionSample(
                            JSON.parse(raw) as AdaptiveModel,
                            values.slice(0, 3).map(([, v]) => v as Record<string, string>),
                            Number(values[3][1]),
                            Number(values[4][1]),
                            this.adaptive.windowMs,
                            this.adaptive.guardEnabled || this.adaptive.liveSettingsEnabled,
                            now
                        );
                        await this.append(`${base}:history`, point);
                    }
                }
            }
        } finally {
            this.sampling = false;
        }
    }

    async read(botId: string | undefined, minutes: number) {
        const bots = await this.connections();
        const selected = botId ? bots.find(bot => bot.id === botId) : bots[0];
        if (botId && !selected) throw new NotFoundException('Bot connection not found');
        const since = String(Date.now() - minutes * 60000);
        const base = selected && this.base(selected);
        const [pods, fleet, history, events, tuning] = await Promise.all([
            this.pods(),
            this.redis.xrange(`${this.root}:fleet`, since, '+', 'COUNT', LIMIT),
            base ? this.redis.xrange(`${base}:history`, since, '+', 'COUNT', LIMIT) : [],
            base ? this.redis.xrevrange(`${base}:decisions`, '+', since, 'COUNT', 300) : [],
            selected && base
                ? this.adaptive.tuningFor({ botConnectionId: selected.id, endpoint: selected.endpoint })
                : undefined
        ]);
        const points = decodeHistory<Point>(history);
        return {
            sampledAt: Date.now(),
            retentionMinutes: 60,
            // Current saved configuration is authoritative even before the first sample,
            // or when historical samples describe a previously selected delivery mode.
            adaptiveEnabled: tuning?.enabled ?? this.adaptive.enabled,
            replyTracking: tuning ? tracksReplies(tuning) : undefined,
            adaptiveController: this.adaptive.operatorEnabled ? tuning?.controller : this.adaptive.strategy,
            deliveryMode: selected?.useDummyEndpoint
                ? 'dummy'
                : this.adaptive.liveSettingsEnabled
                  ? tuning?.enabled
                      ? 'adaptive'
                      : 'fixed'
                  : 'deployment',
            fixedRate: this.adaptive.liveSettingsEnabled && tuning && !tuning.enabled ? tuning.fixedRate : null,
            stackMode: this.stack.enabled,
            bots: bots.map(({ id, handle, useDummyEndpoint }) => ({ id, handle, dummy: useDummyEndpoint === true })),
            selectedBotId: selected?.id ?? null,
            connection: { latest: points.at(-1) ?? null, history: points, events: decodeHistory<Point>(events) },
            fleet: { latest: fleetSample(pods, Date.now()), history: decodeHistory<Point>(fleet), pods }
        };
    }
}
