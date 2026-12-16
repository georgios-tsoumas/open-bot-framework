import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { randomUUID } from 'crypto';
import type { AdaptiveModel } from './adaptive-policy';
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
        const config = new ConfigService({
            BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
            BOT_ADAPTIVE_ENABLED: false
        });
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
        const model = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        expect(model.minimumRate).toBe(30);
        expect(model.settingsRevision).toBe(2);
        expect(await redis.get(markerKey)).toBe(marker);
        expect(model.tuning!.replyTimeoutMs).toBe(10000);
        expect(a.snapshot()[0]).toMatchObject({
            adaptiveEnabled: true,
            guardEnabled: true,
            minimumRate: 30,
            settingsRevision: 2
        });
    });
    it('opts into a 120 second reply deadline and clears the list without a restart', async () => {
        const config = new ConfigService({ BOT_ADAPTIVE_ENABLED: true });
        const a = new AdaptiveDelivery(redis, config, prefix),
            b = new AdaptiveDelivery(peer, config, prefix);
        const first = item(),
            base = a.key(first);
        await redis.set(
            base + ':settings',
            JSON.stringify({ revision: 1, overrides: { requiredReplyTypes: ['message'] } })
        );
        expect(await a.acquire(first)).toBe(0);
        const marker = JSON.parse((await redis.get(a.request(first)))!) as { started: number; deadline: number };
        expect(marker.deadline - marker.started).toBe(120000);
        await redis.set(base + ':settings', JSON.stringify({ revision: 2, overrides: { requiredReplyTypes: [] } }));
        await new Promise(resolve => setTimeout(resolve, 1100));
        expect(await a.acquire(item())).toBe(0);
        expect(await b.acquire(item('other'))).toBe(0);
        expect(await redis.zrange(base + ':pending', 0, -1)).toEqual([a.request(first)]);
        expect((await a.tuningFor(first)).requiredReplyTypes).toEqual([]);
        expect(await redis.zcard(a.key(item('other')) + ':pending')).toBe(0);
    });
    it('a stale process cannot roll back a newer applied revision or its floor', async () => {
        const config = new ConfigService({
            BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
            BOT_ADAPTIVE_ENABLED: true
        });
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
        const model = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        expect(model.settingsRevision).toBe(3);
        expect(model.minimumRate).toBe(40);
        expect(model.rate).toBeGreaterThanOrEqual(40);
    });
    it('disabling clears queued admission without resetting model learning', async () => {
        const config = new ConfigService({
            BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
            BOT_ADAPTIVE_ENABLED: true
        });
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
    it('shares a fixed rate across workers, isolates connections and supports returning to adaptive mode', async () => {
        const config = new ConfigService({
            BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
            BOT_ADAPTIVE_ENABLED: true
        });
        const a = new AdaptiveDelivery(redis, config, prefix),
            b = new AdaptiveDelivery(peer, config, prefix);
        const first = item(),
            base = a.key(first);
        await redis.set(
            `${base}:settings`,
            JSON.stringify({ revision: 1, overrides: { enabled: false, fixedRate: 10 } })
        );
        const started = Date.now();
        const permits = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).acquire(item())));
        const grants = permits.filter(delay => delay === 0).length;
        expect(grants).toBeGreaterThanOrEqual(1);
        expect(grants).toBeLessThanOrEqual(1 + Math.ceil(((Date.now() - started) * 10) / 1000));
        expect(permits.some(delay => delay > 0)).toBe(true);
        const other = item('other');
        await redis.set(
            `${a.key(other)}:settings`,
            JSON.stringify({ revision: 1, overrides: { enabled: false, fixedRate: 10 } })
        );
        expect(await a.acquire(other)).toBe(0);
        expect(await redis.get(`${base}:model`)).toBeNull();
        await redis.set(
            `${base}:settings`,
            JSON.stringify({ revision: 2, overrides: { enabled: false, fixedRate: 50 } })
        );
        const updated = new AdaptiveDelivery(redis, config, prefix);
        await redis.hset(`${base}:fixed-budget`, 'stamp', Date.now(), 'tokens', 0);
        expect(await updated.acquire(item())).toBeLessThanOrEqual(20);
        await redis.set(
            `${base}:settings`,
            JSON.stringify({ revision: 3, overrides: { enabled: true, initialRate: 20 } })
        );
        const adaptiveAgain = new AdaptiveDelivery(peer, config, prefix);
        expect(await adaptiveAgain.acquire(item())).toBe(0);
        const model = JSON.parse((await redis.get(`${base}:model`))!) as {
            settingsRevision: number;
            tuning: { enabled: boolean };
            rate: number;
        };
        expect(model).toMatchObject({ settingsRevision: 3, tuning: { enabled: true }, rate: 20 });
    });
});
