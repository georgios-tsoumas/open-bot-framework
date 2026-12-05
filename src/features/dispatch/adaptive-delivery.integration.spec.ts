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
            BOT_ADAPTIVE_INITIAL_RATE: '100',
            BOT_ADAPTIVE_WINDOW_MS: '100',
            BOT_ADAPTIVE_REPLY_TIMEOUT_MS: '200'
        });
    const data = (connection = 'one', conversation = randomUUID()): AdaptiveDispatch => ({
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
    it('shares admission across replicas but separates two connections using the same URL', async () => {
        const item = data();
        expect(await a.acquire(item)).toBe(0);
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
});
