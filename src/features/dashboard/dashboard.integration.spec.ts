import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { Repository } from 'typeorm';
import { OpenBot } from '../../entities/openbot.entity';
import { AdaptiveDelivery } from '../dispatch/adaptive-delivery';
import { initialModel } from '../dispatch/adaptive-policy';
import { RedisCommands } from '../redis/redis-commands';
import { StackHealthService } from '../health/stack-health.service';
import { DrainStateService } from '../health/drain-state.service';
import { DashboardService } from './dashboard.service';

const integration = process.env.OBF_TEST_REDIS_URI ? describe : describe.skip;
integration('bounded dashboard history on shared Redis', () => {
    let redis: Redis, prefix: string, base: string, service: DashboardService, adaptive: AdaptiveDelivery;
    const bot = {
        id: 'connection-1',
        handle: 'Test connection',
        endpoint: 'http://isolated.invalid/bot?secret=do-not-expose',
        useDummyEndpoint: false
    } as OpenBot;
    beforeEach(async () => {
        redis = new Redis(process.env.OBF_TEST_REDIS_URI!);
        await redis.ping();
        prefix = `obf-dashboard-test-${randomUUID()}`;
        const config = new ConfigService({
            BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
            BOT_ADAPTIVE_ENABLED: 'true',
            DISPATCH_PREFIX: prefix
        });
        adaptive = new AdaptiveDelivery(redis, config, prefix);
        base = adaptive.key({ botConnectionId: bot.id, endpoint: bot.endpoint });
        service = new DashboardService(
            redis,
            { find: () => Promise.resolve([bot]) } as unknown as Repository<OpenBot>,
            config,
            { enabled: false } as StackHealthService,
            {} as DrainStateService
        );
    });
    afterEach(async () => {
        service.onModuleDestroy();
        const keys = await redis.keys(`${prefix}:*`);
        if (keys.length) await redis.del(...keys);
        await redis.quit();
    });
    it('records only the winning rate decision without modifying the committed model', async () => {
        const before = JSON.stringify(initialModel(8));
        const after = JSON.stringify({ ...initialModel(4), reason: 'failed-reply-backoff' });
        await redis.set(`${base}:model`, before);
        const won = await Promise.all(
            [1, 2, 3].map(() => RedisCommands.commitModel.execute(redis, `${base}:model`, before, after, 60000))
        );
        expect(won.reduce((a, b) => a + b)).toBe(1);
        expect(await redis.get(`${base}:model`)).toBe(after);
        expect(await redis.xlen(`${base}:decisions`)).toBe(1);
        const result = await service.read(bot.id, 15);
        expect(result.connection.events[0]).toMatchObject({ from: 8, to: 4, reason: 'failed-reply-backoff' });
        expect(JSON.stringify(result)).not.toContain('do-not-expose');
        expect(await redis.pttl(`${base}:decisions`)).toBeGreaterThan(3500000);
    });
    it.each([10, 20])(
        'counts duplicate failures once and records only actual rate changes from %s',
        async initialRate => {
            adaptive = new AdaptiveDelivery(
                redis,
                new ConfigService({
                    BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
                    BOT_ADAPTIVE_ENABLED: 'true',
                    BOT_ADAPTIVE_STRATEGY: 'errors',
                    BOT_ADAPTIVE_INITIAL_RATE: initialRate
                }),
                prefix
            );
            const request = {
                botConnectionId: bot.id,
                endpoint: bot.endpoint,
                conversationId: randomUUID(),
                activity: { id: randomUUID(), type: 'message' }
            };
            expect(await adaptive.acquire(request)).toBe(0);
            await adaptive.fail(request);
            await adaptive.fail(request);
            const rateChanged = initialRate > 10;
            expect(await redis.xlen(`${base}:decisions`)).toBe(rateChanged ? 1 : 0);
            const signals = await redis.keys(`${base}:signal:*`);
            let failed = 0;
            for (const key of signals) failed += Number(await redis.hget(key, 'failed'));
            expect(failed).toBe(1);
            const events = (await service.read(bot.id, 5)).connection.events;
            if (rateChanged) expect(events[0]).toMatchObject({ from: 20, to: 14, reason: 'failed-reply-backoff' });
            else expect(events).toHaveLength(0);
        }
    );
    it('bounds retained decisions, omits unchanged writes and rejects stale CAS writes', async () => {
        let before = JSON.stringify(initialModel(8));
        await redis.set(`${base}:model`, before);
        for (let i = 0; i < 305; i++) {
            const after = JSON.stringify(initialModel(i + 10));
            await RedisCommands.commitModel.execute(redis, `${base}:model`, before, after, 60000);
            before = after;
        }
        await RedisCommands.commitModel.execute(redis, `${base}:model`, before, before, 60000);
        expect(await RedisCommands.commitModel.execute(redis, `${base}:model`, '{}', before, 60000)).toBe(0);
        expect(await redis.xlen(`${base}:decisions`)).toBe(300);
    });
    it('samples once across replicas, leaves the model unchanged and retains explicit empty states', async () => {
        const before = JSON.stringify(initialModel(8));
        await redis.set(`${base}:model`, before);
        const replica = new DashboardService(
            redis,
            { find: () => Promise.resolve([bot]) } as unknown as Repository<OpenBot>,
            new ConfigService({
                BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
                BOT_ADAPTIVE_ENABLED: 'true',
                DISPATCH_PREFIX: prefix
            }),
            { enabled: false } as StackHealthService,
            {} as DrainStateService
        );
        await Promise.all([service.sample(), replica.sample()]);
        const result = await service.read(bot.id, 15);
        expect(result.connection.history).toHaveLength(1);
        expect(result.connection.latest).toMatchObject({ allowance: 8, sent: 0, meanMs: null });
        expect(result.fleet.latest.averageLoad).toBeNull();
        expect(await redis.get(`${base}:model`)).toBe(before);
        expect(await redis.pttl(`${base}:history`)).toBeGreaterThan(3500000);
        await expect(service.read('unknown', 5)).rejects.toThrow('Bot connection not found');
    });
    it('caps samples at one hour and bounds the requested history window', async () => {
        const bucket = Math.floor(Date.now() / 5000) * 5000;
        const pipe = redis.pipeline();
        for (let i = 720; i > 0; i--) {
            const at = bucket - i * 5000;
            pipe.xadd(`${base}:history`, `${at}-0`, 'data', JSON.stringify({ at, allowance: 8 }));
        }
        await pipe.exec();
        await redis.set(`${base}:model`, JSON.stringify(initialModel(8)));
        await service.sample();
        expect(await redis.xlen(`${base}:history`)).toBe(720);
        const result = await service.read(bot.id, 5);
        expect(result.connection.history.length).toBeLessThanOrEqual(61);
        expect(result.connection.history.length).toBeGreaterThan(58);
    });
    it('uses saved enablement before traffic and ignores stale historical mode flags', async () => {
        const config = new ConfigService({
            BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
            BOT_ADAPTIVE_ENABLED: 'false',
            DISPATCH_PREFIX: prefix
        });
        const create = () =>
            new DashboardService(
                redis,
                { find: () => Promise.resolve([bot]) } as unknown as Repository<OpenBot>,
                config,
                { enabled: false } as StackHealthService,
                {} as DrainStateService
            );
        await redis.set(`${base}:settings`, JSON.stringify({ revision: 1, overrides: { enabled: true } }));
        const enabled = await create().read(bot.id, 15);
        expect(enabled.adaptiveEnabled).toBe(true);
        expect(enabled.deliveryMode).toBe('adaptive');
        expect(enabled.connection.latest).toBeNull();
        await redis.xadd(`${base}:history`, '*', 'data', JSON.stringify({ at: Date.now(), adaptiveEnabled: true }));
        await redis.set(
            `${base}:settings`,
            JSON.stringify({ revision: 2, overrides: { enabled: false, fixedRate: 30 } })
        );
        const fixed = await create().read(bot.id, 15);
        expect(fixed).toMatchObject({ adaptiveEnabled: false, deliveryMode: 'fixed', fixedRate: 30 });
        expect(fixed.connection.latest?.adaptiveEnabled).toBe(true);
    });
});
