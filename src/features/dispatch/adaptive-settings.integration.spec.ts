import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { randomUUID } from 'crypto';
import { AdaptiveDelivery, AdaptiveDispatch } from './adaptive-delivery';

const integration = process.env.OBF_TEST_REDIS_URI ? describe : describe.skip;
integration('live settings across adaptive workers', () => {
    let redis: Redis, peer: Redis, prefix: string;
    const item = (bot = 'one'): AdaptiveDispatch => ({
        botConnectionId: bot,
        endpoint: 'http://isolated.invalid',
        conversationId: randomUUID(),
        activity: { id: randomUUID(), type: 'message' }
    });
    beforeEach(() => {
        redis = new Redis(process.env.OBF_TEST_REDIS_URI!);
        peer = redis.duplicate();
        prefix = `obf-live-settings-${randomUUID()}`;
    });
    afterEach(async () => {
        const keys = await redis.keys(`${prefix}:*`);
        if (keys.length) await redis.del(...keys);
        await Promise.all([redis.quit(), peer.quit()]);
    });
    it('enables a connection despite a disabled environment default, preserves pending deadlines and isolates other bots', async () => {
        const config = new ConfigService({ BOT_ADAPTIVE_ENABLED: false });
        const a = new AdaptiveDelivery(redis, config, prefix),
            b = new AdaptiveDelivery(peer, config, prefix);
        const first = item(),
            base = a.key(first);
        await redis.set(
            `${base}:settings`,
            JSON.stringify({
                revision: 1,
                overrides: { enabled: true, minimumRate: 20, initialRate: 20, replyTimeoutMs: 60000 }
            })
        );
        expect(await a.acquire(first)).toBe(0);
        expect(await b.enabledFor(first)).toBe(true);
        expect(await b.enabledFor(item('other'))).toBe(false);
        const markerKey = (await redis.zrange(`${base}:pending`, 0, -1))[0];
        const marker = await redis.get(markerKey);
        await redis.set(
            `${base}:settings`,
            JSON.stringify({
                revision: 2,
                overrides: { enabled: true, minimumRate: 30, initialRate: 30, replyTimeoutMs: 10000 }
            })
        );
        await new Promise(resolve => setTimeout(resolve, 1100));
        await Promise.all([a.tick(), b.tick()]);
        const model = JSON.parse((await redis.get(`${base}:model`))!);
        expect(model.minimumRate).toBe(30);
        expect(model.settingsRevision).toBe(2);
        expect(await redis.get(markerKey)).toBe(marker);
        expect(model.tuning.replyTimeoutMs).toBe(10000);
        expect(a.snapshot()[0]).toMatchObject({
            adaptiveEnabled: true,
            guardEnabled: true,
            minimumRate: 30,
            settingsRevision: 2
        });
    });
    it('a stale process cannot roll back a newer applied revision or its floor', async () => {
        const config = new ConfigService({ BOT_ADAPTIVE_ENABLED: true });
        const a = new AdaptiveDelivery(redis, config, prefix),
            stale = new AdaptiveDelivery(peer, config, prefix);
        const first = item(),
            base = a.key(first);
        await stale.enabledFor(first);
        await redis.set(
            `${base}:settings`,
            JSON.stringify({ revision: 3, overrides: { minimumRate: 40, initialRate: 40 } })
        );
        await a.acquire(first);
        await stale.acquire(item());
        const model = JSON.parse((await redis.get(`${base}:model`))!);
        expect(model.settingsRevision).toBe(3);
        expect(model.minimumRate).toBe(40);
        expect(model.rate).toBeGreaterThanOrEqual(40);
    });
    it('disabling clears queued admission without resetting model learning', async () => {
        const config = new ConfigService({ BOT_ADAPTIVE_ENABLED: true });
        const a = new AdaptiveDelivery(redis, config, prefix);
        const first = item(),
            queued = item(),
            base = a.key(first);
        await a.acquire(first);
        const prior = await redis.get(`${base}:model`);
        await redis.hset(`${base}:budget`, 'stamp', Date.now(), 'tokens', 0);
        expect(await a.acquire(queued)).toBeGreaterThan(0);
        const queuedKey = (await redis.zrange(`${base}:admission`, 0, -1))[0];
        await redis.set(`${base}:settings`, JSON.stringify({ revision: 1, overrides: { enabled: false } }));
        const restarted = new AdaptiveDelivery(peer, config, prefix);
        expect(await restarted.enabledFor(first)).toBe(false);
        expect(await restarted.acquire(queued)).toBe(0);
        expect(await redis.zscore(`${base}:admission`, queuedKey)).toBeNull();
        expect(await redis.get(`${base}:model`)).toBe(prior);
    });
});
