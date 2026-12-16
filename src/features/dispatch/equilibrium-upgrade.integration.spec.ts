import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { AdaptiveDelivery, AdaptiveDispatch } from './adaptive-delivery';
import { AdaptiveModel, initialModel } from './adaptive-policy';

const integration = process.env.OBF_TEST_REDIS_URI ? describe : describe.skip;
integration('explicit equilibrium controller upgrade with shared Redis', () => {
    let redis: Redis, peer: Redis, prefix: string;
    beforeEach(() => {
        redis = new Redis(process.env.OBF_TEST_REDIS_URI!);
        peer = redis.duplicate();
        prefix = `obf-upgrade-${randomUUID()}`;
    });
    afterEach(async () => {
        const keys = await redis.keys(`${prefix}:*`);
        if (keys.length) await redis.del(...keys);
        await Promise.all([redis.quit(), peer.quit()]);
    });
    const config = () =>
        new ConfigService({
            BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
            BOT_ADAPTIVE_ENABLED: 'true',
            BOT_ADAPTIVE_STRATEGY: 'equilibrium'
        });
    const item = (): AdaptiveDispatch => ({
        botConnectionId: 'one',
        endpoint: 'http://isolated.invalid',
        conversationId: randomUUID(),
        activity: { id: randomUUID(), type: 'message' }
    });
    it('upgrades before admission without resetting the token budget or pending correlation', async () => {
        const a = new AdaptiveDelivery(redis, config(), prefix),
            b = new AdaptiveDelivery(peer, config(), prefix);
        const first = item(),
            second = item(),
            base = a.key(first);
        const legacy = new AdaptiveDelivery(
            redis,
            new ConfigService({
                BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
                BOT_ADAPTIVE_ENABLED: 'true',
                BOT_ADAPTIVE_STRATEGY: 'errors'
            }),
            prefix
        );
        expect(await legacy.acquire(first)).toBe(0);
        const raw = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        raw.successes = 77;
        raw.baselineMs = 8000;
        await redis.set(`${base}:model`, JSON.stringify(raw));
        const pending = await redis.zrange(`${base}:pending`, 0, -1);
        expect(pending).toHaveLength(1);
        const values = await Promise.all([a.acquire(second), b.acquire(item())]);
        const upgraded = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        expect(upgraded.equilibrium).toBeDefined();
        expect(upgraded.successes).toBe(77);
        expect(upgraded.baselineMs).toBe(8000);
        expect(await redis.get(pending[0])).not.toBeNull();
        expect(values.some(v => v > 0)).toBe(true);
        expect(await redis.hget(`${base}:budget`, 'admissionSequence')).not.toBe('1');
        const restarted = new AdaptiveDelivery(peer, config(), prefix);
        await restarted.tick();
        expect((JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel).successes).toBe(77);
    });
    it('migrates idle registered models through concurrent ticks and keeps the floor', async () => {
        const a = new AdaptiveDelivery(redis, config(), prefix),
            b = new AdaptiveDelivery(peer, config(), prefix),
            data = item();
        const base = a.key(data);
        await redis.set(`${base}:model`, JSON.stringify({ ...initialModel(0.1), successes: 42, baselineMs: 9000 }));
        await redis.zadd(`${prefix}:adaptive:v1:registry`, Date.now(), base);
        await Promise.all([a.tick(), b.tick()]);
        const m = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        expect(m).toMatchObject({ rate: 10, successes: 42, equilibrium: { baselineMs: 9000, healthyRate: 0 } });
        expect(m.equilibrium!.healthySince).toBe(0);
    });
    it('honors an explicit whole-fleet legacy switch without resetting counters', async () => {
        const a = new AdaptiveDelivery(redis, config(), prefix),
            first = item();
        await a.acquire(first);
        await a.fail(first, true);
        const base = a.key(first),
            prior = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        const legacy = new AdaptiveDelivery(
            peer,
            new ConfigService({
                BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
                BOT_ADAPTIVE_ENABLED: 'true',
                BOT_ADAPTIVE_STRATEGY: 'errors'
            }),
            prefix
        );
        await legacy.acquire(item());
        const next = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        expect(next.equilibrium).toBeUndefined();
        expect(next.successes).toBe(prior.successes);
        expect(next.rate).toBe(prior.rate);
    });
});
