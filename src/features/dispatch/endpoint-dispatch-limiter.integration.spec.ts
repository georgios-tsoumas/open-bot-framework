import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { EndpointDispatchLimiter } from './endpoint-dispatch-limiter';

const integration = process.env.OBF_TEST_REDIS_URI ? describe : describe.skip;
integration('shared endpoint admission with real Redis', () => {
    let redis: Redis, peer: Redis, prefix: string;
    const endpoint = 'http://isolated.invalid/bot';
    const config = (rate: number, burst = 1) =>
        new ConfigService({
            BOT_DISPATCH_RATE_PER_SECOND: rate,
            BOT_DISPATCH_BURST: burst,
            BOT_DISPATCH_BACKOFF_MS: 100
        });
    beforeEach(async () => {
        prefix = `obf-limiter-test-${randomUUID()}`;
        redis = new Redis(process.env.OBF_TEST_REDIS_URI!);
        peer = redis.duplicate();
        await Promise.all([redis.ping(), peer.ping()]);
    });
    afterEach(async () => {
        const keys = await redis.keys(`${prefix}:*`);
        if (keys.length) await redis.del(...keys);
        await Promise.all([redis.quit(), peer.quit()]);
    });
    it('spends one aggregate burst across independent worker connections', async () => {
        const a = new EndpointDispatchLimiter(redis, config(1, 3), prefix);
        const b = new EndpointDispatchLimiter(peer, config(1, 3), prefix);
        const permits = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).acquire(endpoint)));
        expect(permits.filter(ms => ms === 0)).toHaveLength(3);
        expect(permits.filter(ms => ms > 0).every(ms => ms <= 1000)).toBe(true);
        expect(await b.acquire('http://isolated.invalid/other')).toBe(0);
    });
    it('refills at the configured rate without reserving or accumulating denied permits', async () => {
        const a = new EndpointDispatchLimiter(redis, config(5), prefix);
        expect(await a.acquire(endpoint)).toBe(0);
        const delay = await a.acquire(endpoint);
        expect(delay).toBeGreaterThan(0);
        await new Promise(resolve => setTimeout(resolve, delay + 10));
        expect(await a.acquire(endpoint)).toBe(0);
        expect(await a.acquire(endpoint)).toBeGreaterThan(0);
    });
    it('shares and extends cooldown, then resumes without a stored burst', async () => {
        const a = new EndpointDispatchLimiter(redis, config(10, 4), prefix);
        const b = new EndpointDispatchLimiter(peer, config(10, 4), prefix);
        await a.feedback(endpoint, 429, '1');
        await b.feedback(endpoint, 503, undefined);
        expect(await b.acquire(endpoint)).toBeGreaterThan(800);
        expect(await b.acquire('http://isolated.invalid/other')).toBe(0);
        await new Promise(resolve => setTimeout(resolve, 1120));
        expect(await b.acquire(endpoint)).toBe(0);
        expect(await a.acquire(endpoint)).toBeGreaterThan(0);
    });
    it('still honors explicit overload feedback when the static rate cap is disabled', async () => {
        const a = new EndpointDispatchLimiter(redis, config(0), prefix);
        expect(await a.acquire(endpoint)).toBe(0);
        await a.feedback(endpoint, 503, '1');
        expect(await a.acquire(endpoint)).toBeGreaterThan(800);
    });
    it('does not grant a permit when Redis is unavailable', async () => {
        const offline = new Redis(process.env.OBF_TEST_REDIS_URI!, { lazyConnect: true, enableOfflineQueue: false });
        offline.disconnect();
        const a = new EndpointDispatchLimiter(offline, config(10), prefix);
        await expect(a.acquire(endpoint)).rejects.toThrow();
    });
    it('bypasses the legacy static rate in adaptive mode but retains explicit overload cooldown', async () => {
        const limiter = new EndpointDispatchLimiter(redis, config(1), prefix);
        expect(await limiter.acquire(endpoint)).toBe(0);
        expect(await limiter.acquire(endpoint)).toBeGreaterThan(0);
        expect(await limiter.acquire(endpoint, true)).toBe(0);
        await limiter.feedback(endpoint, 503, '1');
        expect(await limiter.acquire(endpoint, true)).toBeGreaterThan(800);
    });
});
