import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { AdaptiveDelivery, AdaptiveDispatch } from './adaptive-delivery';
import { AdaptiveModel } from './adaptive-policy';
import { ActivityStoreService } from '../directline/activity-store.service';
import { Activity } from 'botframework-schema';
const integration = process.env.OBF_TEST_REDIS_URI ? describe : describe.skip;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
integration('adaptive actual-reply correlation and distributed learning', () => {
    let redis: Redis, peer: Redis, prefix: string, a: AdaptiveDelivery, b: AdaptiveDelivery;
    const config = () =>
        new ConfigService({
            BOT_ADAPTIVE_ENABLED: 'true',
            BOT_ADAPTIVE_STRATEGY: 'latency',
            BOT_ADAPTIVE_INITIAL_RATE: '100',
            BOT_ADAPTIVE_WINDOW_MS: '100',
            BOT_ADAPTIVE_REPLY_TIMEOUT_MS: '200'
        });
    const data = (connection = 'one', conversation: string = randomUUID()): AdaptiveDispatch => ({
        botConnectionId: connection,
        conversationId: conversation,
        endpoint: 'http://isolated.invalid/bot',
        activity: { id: randomUUID(), type: 'message' }
    });
    beforeEach(async () => {
        redis = new Redis(process.env.OBF_TEST_REDIS_URI!);
        peer = redis.duplicate();
        prefix = `obf-adaptive-test-${randomUUID()}`;
        a = new AdaptiveDelivery(redis, config(), prefix);
        b = new AdaptiveDelivery(peer, config(), prefix);
        await redis.ping();
    });
    afterEach(async () => {
        const keys = await redis.keys(`${prefix}:*`);
        if (keys.length) await redis.del(...keys);
        await Promise.all([redis.quit(), peer.quit()]);
    });
    const reply = async (item: AdaptiveDispatch) => {
        const store = new ActivityStoreService(peer);
        const cursor = await store.saveAndPublish(item.conversationId, 1, {
            type: 'message',
            id: randomUUID(),
            replyToId: item.activity.id
        } as Activity);
        await b.observe(item.conversationId, cursor, item.activity.id);
        return cursor;
    };
    const errors = () => {
        const c = config();
        c.set('BOT_ADAPTIVE_STRATEGY', 'errors');
        return c;
    };
    it('cuts the shared rate immediately on one failure without waiting for an unfinished cohort', async () => {
        a = new AdaptiveDelivery(redis, errors(), prefix);
        b = new AdaptiveDelivery(peer, errors(), prefix);
        const first = data(),
            second = data();
        await a.acquire(first);
        await sleep(20);
        await b.acquire(second);
        await a.fail(first);
        let model = JSON.parse((await redis.get(`${a.key(first)}:model`))!) as AdaptiveModel;
        expect(model.rate).toBe(70);
        expect(model.errorProbe?.retreats).toBe(1);
        // Same-generation failures across replicas cannot cause repeated multiplicative cuts.
        await b.fail(second);
        model = JSON.parse((await redis.get(`${a.key(first)}:model`))!) as AdaptiveModel;
        expect(model.rate).toBe(70);
        expect(model.errorProbe?.retreats).toBe(1);
        await sleep(110);
        await Promise.all([a.tick(), b.tick()]);
        model = JSON.parse((await redis.get(`${a.key(first)}:model`))!) as AdaptiveModel;
        expect(model.rate).toBe(70);
        expect(model.failures).toBe(2);
        expect(model.errorProbe?.retreats).toBe(1);
        const stillFailing = data();
        expect(await a.acquire(stillFailing)).toBe(0);
        await a.fail(stillFailing);
        model = JSON.parse((await redis.get(`${a.key(first)}:model`))!) as AdaptiveModel;
        expect(model.rate).toBeCloseTo(49);
        expect(model.errorProbe?.retreats).toBe(2);
    });
    it('pauses every replica for one window after a cut so an old overload burst cannot collapse the new rate', async () => {
        a = new AdaptiveDelivery(redis, errors(), prefix);
        b = new AdaptiveDelivery(peer, errors(), prefix);
        const first = data(),
            next = data();
        await a.acquire(first);
        await a.fail(first);
        expect(await b.acquire(next)).toBeGreaterThan(0);
        await b.fail(next); // A denied admission did not create an observation.
        const key = `${a.key(first)}:model`;
        expect((JSON.parse((await redis.get(key))!) as AdaptiveModel).rate).toBe(70);
        await sleep(120);
        expect(await b.acquire(next)).toBe(0);
        await b.fail(next);
        expect((JSON.parse((await redis.get(key))!) as AdaptiveModel).rate).toBeCloseTo(49);
    });
    it('honours backoff discovered while expiring a prior request in the same conversation', async () => {
        a = new AdaptiveDelivery(redis, errors(), prefix);
        const first = data(),
            next = data('one', first.conversationId);
        await a.acquire(first);
        await sleep(240);
        expect(await a.acquire(next)).toBeGreaterThan(0);
        const model = JSON.parse((await redis.get(`${a.key(first)}:model`))!) as AdaptiveModel;
        expect(model.rate).toBe(70);
        expect(model.errorProbe?.retreats).toBe(1);
    });
    it('backs off when a reply goes missing and excludes pre-dispatch cancellations', async () => {
        a = new AdaptiveDelivery(redis, errors(), prefix);
        const skipped = data(),
            missing = data();
        await a.acquire(skipped);
        await a.fail(skipped, true);
        expect((JSON.parse((await redis.get(`${a.key(skipped)}:model`))!) as AdaptiveModel).rate).toBe(100);
        await sleep(20);
        await a.acquire(missing);
        await sleep(240);
        await a.tick();
        const model = JSON.parse((await redis.get(`${a.key(missing)}:model`))!) as AdaptiveModel;
        expect(model.rate).toBe(70);
        expect(model.failures).toBe(1);
        expect(model.skipped).toBe(1);
    });
    it('uses the persisted per-connection surface after restart without applying it to another bot', async () => {
        const fixtureConfig = errors();
        fixtureConfig.set('BOT_ADAPTIVE_MIN_REPLIES', 1);
        a = new AdaptiveDelivery(redis, fixtureConfig, prefix);
        const item = data();
        await a.acquire(item);
        const key = `${a.key(item)}:model`;
        const model = JSON.parse((await redis.get(key))!) as AdaptiveModel;
        model.previousReplyMs = 500;
        model.cells['known-loss'] = {
            observations: 10,
            messages: 100,
            qualifiedMessages: 100,
            recommendedRate: 7,
            achievedRate: 10,
            failureFraction: 1,
            replyMs: 500
        };
        await redis.set(key, JSON.stringify(model));
        await a.fail(item);
        await sleep(110);
        const restarted = new AdaptiveDelivery(peer, fixtureConfig, prefix);
        await restarted.tick();
        const recovered = JSON.parse((await redis.get(key))!) as AdaptiveModel;
        expect(recovered.rate).toBeCloseTo(7);
        expect(recovered.surfacePrediction).toBeCloseTo(7);
        const other = data('independent');
        await restarted.acquire(other);
        expect((JSON.parse((await redis.get(`${restarted.key(other)}:model`))!) as AdaptiveModel).rate).toBe(100);
    });
    it('does not let a new request steal the permit from an older waiter on another replica', async () => {
        a = new AdaptiveDelivery(redis, errors(), prefix);
        b = new AdaptiveDelivery(peer, errors(), prefix);
        const initial = data(),
            older = data(),
            newer = data();
        await a.acquire(initial);
        const budget = `${a.key(initial)}:budget`;
        const clock = await redis.time();
        const frozen = Number(clock[0]) * 1000 + Number(clock[1]) / 1000 + 60000;
        await redis.hset(budget, 'tokens', 0, 'stamp', frozen);
        expect(await a.acquire(older)).toBeGreaterThan(0);
        await redis.hset(budget, 'tokens', 1);
        expect(await b.acquire(newer)).toBeGreaterThan(0);
        expect(await a.acquire(older)).toBe(0);
    });
    it('preserves a waiter position across polls and releases canceled waiters without bot failures', async () => {
        a = new AdaptiveDelivery(redis, errors(), prefix);
        b = new AdaptiveDelivery(peer, errors(), prefix);
        const initial = data(),
            older = data(),
            second = data(),
            third = data();
        await a.acquire(initial);
        await a.fail(initial, true);
        const base = a.key(initial),
            budget = `${base}:budget`;
        await redis.hset(budget, 'tokens', 0, 'stamp', Date.now() + 60000);
        expect(await a.acquire(older)).toBeGreaterThan(0);
        expect(await b.acquire(second)).toBeGreaterThan(0);
        expect(await a.acquire(older)).toBeGreaterThan(0);
        expect(await b.acquire(third)).toBeGreaterThan(0);
        await redis.hset(budget, 'tokens', 1);
        expect(await b.acquire(second)).toBeGreaterThan(0);
        await a.fail(older, true);
        expect(await b.acquire(second)).toBe(0);
        await b.fail(second, true);
        await redis.hset(budget, 'tokens', 1);
        expect(await a.acquire(third)).toBe(0);
        expect((JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel).rate).toBe(100);
        expect(await redis.zcard(`${base}:admission`)).toBe(0);
        expect(await redis.zcard(`${base}:admission-leases`)).toBe(0);
    });
    it('allows another replica to proceed when a waiting worker disappears', async () => {
        a = new AdaptiveDelivery(redis, errors(), prefix);
        b = new AdaptiveDelivery(peer, errors(), prefix);
        const initial = data(),
            lost = data(),
            survivor = data();
        await a.acquire(initial);
        await a.fail(initial, true);
        const base = a.key(initial),
            budget = `${base}:budget`;
        await redis.hset(budget, 'tokens', 0, 'stamp', Date.now() + 60000);
        await a.acquire(lost);
        const [lostKey] = await redis.zrange(`${base}:admission`, 0, -1);
        // Simulate lease expiry instead of making this test depend on a two-second sleep.
        await redis.zadd(`${base}:admission-leases`, 0, lostKey);
        await redis.hset(budget, 'tokens', 1);
        expect(await b.acquire(survivor)).toBe(0);
        expect(await redis.zcard(`${base}:admission`)).toBe(0);
        expect((JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel).failures).toBe(0);
    });
    it('bounds waiting metadata and does not admit a request past its delivery deadline', async () => {
        const c = errors();
        c.set('BOT_ADAPTIVE_MAX_PENDING', 2);
        a = new AdaptiveDelivery(redis, c, prefix);
        const initial = data(),
            one = data(),
            two = data(),
            extra = data();
        await a.acquire(initial);
        await a.fail(initial, true);
        const base = a.key(initial),
            budget = `${base}:budget`;
        await redis.hset(budget, 'tokens', 0, 'stamp', Date.now() + 60000);
        await a.acquire(one);
        await a.acquire(two);
        expect(await a.acquire(extra)).toBeGreaterThan(0);
        expect(await redis.zcard(`${base}:admission`)).toBe(2);
        await a.fail(one, true);
        await a.fail(two, true);
        await redis.hset(budget, 'tokens', 1);
        expect(await a.acquire(extra, false, Date.now() - 1)).toBeGreaterThan(0);
        expect(await redis.zcard(`${base}:admission`)).toBe(0);
        expect(await redis.zcard(`${base}:pending`)).toBe(0);
    });
    it('defaults to error-boundary probing and validates the new controls', () => {
        expect(new AdaptiveDelivery(redis, new ConfigService(), prefix).strategy).toBe('errors');
        for (const [key, value] of [
            ['BOT_ADAPTIVE_STRATEGY', 'other'],
            ['BOT_ADAPTIVE_GROWTH_PERCENT', 0],
            ['BOT_ADAPTIVE_BACKOFF_PERCENT', 100],
            ['BOT_ADAPTIVE_HEALTHY_WINDOWS', 0]
        ]) {
            expect(() => new AdaptiveDelivery(redis, new ConfigService({ [key]: value }), prefix)).toThrow();
        }
    });
    it('shares admission across replicas but separates two connections using the same URL', async () => {
        const item = data();
        expect(await a.acquire(item)).toBe(0);
        // Freeze refill for this admission fixture: a busy CI runner may otherwise
        // replenish the 10 ms token between these two Redis round trips.
        const clock = await redis.time();
        await redis.hset(`${a.key(item)}:budget`, 'stamp', Number(clock[0]) * 1000 + Number(clock[1]) / 1000 + 60000);
        expect(await b.acquire(data())).toBeGreaterThan(0);
        expect(await b.acquire(data('two'))).toBe(0);
    });
    it('times the published bot reply once, ignores old watermarks, and retains state across instances', async () => {
        const item = data();
        await a.acquire(item);
        await b.observe(item.conversationId, 'v2:0-0', item.activity.id);
        await sleep(40);
        const cursor = await reply(item);
        await b.observe(item.conversationId, cursor, item.activity.id);
        await sleep(110);
        await Promise.all([a.tick(), b.tick()]);
        const model = JSON.parse((await redis.get(`${a.key(item)}:model`))!) as AdaptiveModel;
        expect(model.successes).toBe(1);
        expect(model.previousReplyMs).toBeGreaterThanOrEqual(35);
        expect(model.failures).toBe(0);
        const restarted = new AdaptiveDelivery(peer, config(), prefix);
        await restarted.tick();
        expect(restarted.snapshot()[0].successes).toBe(1);
    });
    it('counts failed attempts but excludes retry reply latency even with an explicit replyToId', async () => {
        const item = data();
        expect(await a.acquire(item)).toBe(0);
        await a.fail(item);
        await sleep(20);
        expect(await a.acquire(item, true)).toBe(0);
        await reply(item);
        await sleep(110);
        await a.tick();
        const model = JSON.parse((await redis.get(`${a.key(item)}:model`))!) as AdaptiveModel;
        expect(model.failures).toBe(1);
        expect(model.skipped).toBe(1);
        expect(model.successes).toBe(0);
    });
    it('counts an absent actual reply as failure even though the HTTP request could have ACKed', async () => {
        const item = data();
        await a.acquire(item);
        await sleep(240);
        await Promise.all([a.tick(), b.tick()]);
        const model = JSON.parse((await redis.get(`${a.key(item)}:model`))!) as AdaptiveModel;
        expect(model.failures).toBe(1);
        expect(model.successes).toBe(0);
        expect(model.rate).toBeLessThan(100);
    });
    it('excludes overlapping uncorrelated samples and accepts an empty initial watermark', async () => {
        const conv = randomUUID(),
            first = data('one', conv),
            second = data('one', conv);
        await a.acquire(first);
        await sleep(12);
        await b.acquire(second);
        const store = new ActivityStoreService(redis);
        const cursor = await store.saveAndPublish(conv, 1, { type: 'message', id: randomUUID() } as Activity);
        await a.observe(conv, cursor);
        await sleep(240);
        await a.tick();
        const model = JSON.parse((await redis.get(`${a.key(first)}:model`))!) as AdaptiveModel;
        expect(model.successes).toBe(0);
        expect(model.failures).toBe(0);
        expect(model.skipped).toBe(2);
        const greeting = data('greeting');
        await a.acquire(greeting);
        await sleep(15);
        const greetingCursor = await store.saveAndPublish(greeting.conversationId, 1, {
            type: 'message',
            text: 'welcome'
        } as Activity);
        await a.observe(greeting.conversationId, greetingCursor);
        await sleep(110);
        await a.tick();
        expect((JSON.parse((await redis.get(`${a.key(greeting)}:model`))!) as AdaptiveModel).successes).toBe(1);
    });
    it('does not grant a permit when Redis is unavailable', async () => {
        const offline = new Redis(process.env.OBF_TEST_REDIS_URI!, { lazyConnect: true, enableOfflineQueue: false });
        offline.disconnect();
        const controller = new AdaptiveDelivery(offline, config(), prefix);
        await expect(controller.acquire(data())).rejects.toThrow();
    });
    it('classifies a late reply as failed even before the expiry sweep runs', async () => {
        const item = data();
        await a.acquire(item);
        await sleep(220);
        await reply(item);
        await a.tick();
        const model = JSON.parse((await redis.get(`${a.key(item)}:model`))!) as AdaptiveModel;
        expect(model.failures).toBe(1);
        expect(model.successes).toBe(0);
    });
    it('learns failures independently for two bot connections sharing one endpoint', async () => {
        const failing = data('failing'),
            healthy = data('healthy');
        await a.acquire(failing);
        await b.acquire(healthy);
        await a.fail(failing);
        await reply(healthy);
        await sleep(110);
        await Promise.all([a.tick(), b.tick()]);
        const bad = JSON.parse((await redis.get(`${a.key(failing)}:model`))!) as AdaptiveModel;
        const good = JSON.parse((await redis.get(`${b.key(healthy)}:model`))!) as AdaptiveModel;
        expect(bad.failures).toBe(1);
        expect(bad.rate).toBeLessThan(100);
        expect(good.failures).toBe(0);
        expect(good.successes).toBe(1);
        expect(good.rate).toBe(100);
    });
    it('fences old complete cohorts at the Redis decision window across replicas', async () => {
        const item = data();
        await a.acquire(item);
        const base = a.key(item);
        const time = await redis.time();
        const window = Math.floor((Number(time[0]) * 1000 + Number(time[1]) / 1000) / 100);
        for (let offset = 4; offset >= 1; offset--) {
            const epoch = window - offset;
            const key = `${base}:cohort:${epoch}`;
            await redis.set(
                key,
                JSON.stringify({
                    sent: 10,
                    done: 10,
                    ok: 10,
                    failed: 0,
                    skipped: 0,
                    latencySum: 5000,
                    allowanceSum: 1000,
                    demand: 1,
                    window: epoch,
                    windowMs: 100
                }),
                'EX',
                10
            );
            await redis.zadd(`${base}:cohorts`, epoch, key);
        }
        await Promise.all([a.tick(), b.tick()]);
        const model = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        expect(model.rate).toBe(105);
        expect(model.successes).toBe(40);
        expect(model.probe!.changedWindow).toBeGreaterThanOrEqual(window);
    });
});
