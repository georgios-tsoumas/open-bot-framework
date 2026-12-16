import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { randomUUID } from 'crypto';
import { AdaptiveDelivery, AdaptiveDispatch } from './adaptive-delivery';
import { RedisCommands } from '../redis/redis-commands';
import { initialOperator } from './operator-policy';
import { initialModel, AdaptiveModel } from './adaptive-policy';

const integration = process.env.OBF_TEST_REDIS_URI ? describe : describe.skip;
integration('operator shared runtime', () => {
    let redis: Redis, peer: Redis, prefix: string, a: AdaptiveDelivery, b: AdaptiveDelivery;
    const item = (): AdaptiveDispatch => ({
        botConnectionId: 'operator-test',
        endpoint: 'http://isolated.invalid',
        conversationId: randomUUID(),
        activity: { id: randomUUID(), type: 'message' }
    });
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    beforeEach(() => {
        redis = new Redis(process.env.OBF_TEST_REDIS_URI!);
        peer = redis.duplicate();
        prefix = `obf-operator-test-${randomUUID()}`;
        const config = new ConfigService({
            BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
            BOT_ADAPTIVE_ENABLED: true
        });
        a = new AdaptiveDelivery(redis, config, prefix);
        b = new AdaptiveDelivery(peer, config, prefix);
    });
    afterEach(async () => {
        const keys = await redis.keys(`${prefix}:*`);
        if (keys.length) await redis.del(...keys);
        await Promise.all([redis.quit(), peer.quit()]);
    });
    const read = async (base: string) =>
        JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel & {
            operator: ReturnType<typeof initialOperator>;
        };
    async function demand(base: string, n = 50) {
        const now = Date.now();
        const batch = redis.multi();
        for (let i = 0; i < n; i++) batch.zadd(`${base}:operator-demand`, now, randomUUID());
        await batch.exec();
    }
    it('counts unique enqueues once even across duplicate API calls; retries are not demand', async () => {
        const data = item(),
            base = a.key(data),
            id = data.activity.id!;
        const args: Parameters<typeof RedisCommands.enqueueReceipt.execute> = [
            redis,
            `${prefix}:receipt`,
            `${prefix}:admission`,
            4096,
            JSON.stringify({ data }),
            600,
            Date.now() + 60000,
            id,
            base
        ];
        await Promise.all(Array.from({ length: 8 }, () => RedisCommands.enqueueReceipt.execute(...args)));
        expect(await redis.zcard(`${base}:operator-demand`)).toBe(1);
        expect(await a.acquire(data)).toBe(0);
        expect(await redis.zcard(`${base}:operator-queued`)).toBe(0);
        await a.fail(data, false, true);
        await sleep(60);
        await a.acquire(data, true);
        expect(await redis.zcard(`${base}:operator-demand`)).toBe(1);
    });
    it('allows one increase per second across replicas and consumes failures only once', async () => {
        const data = item(),
            base = a.key(data);
        await a.acquire(data);
        await a.tick();
        await demand(base);
        const model = await read(base);
        model.operator.lastTickAt = Date.now() - 1050;
        await redis.set(`${base}:model`, JSON.stringify(model));
        await Promise.all([a.tick(), b.tick()]);
        expect((await read(base)).rate).toBeCloseTo(22, 0);
        await Promise.all([a.fail(data, false, true), b.fail(data, false, true)]);
        expect(await redis.hget(`${base}:operator-signals`, 'http')).toBe('1');
        const ready = await read(base);
        ready.operator.lastTickAt = Date.now() - 1050;
        await redis.set(`${base}:model`, JSON.stringify(ready));
        await Promise.all([a.tick(), b.tick()]);
        const held = await read(base);
        expect(held.operator.mode).toBe('ramp-hold');
        expect(held.operator.seenHttp).toBe(1);
        await a.tick();
        expect((await read(base)).operator.rampBursts).toBe(1);
    });
    it('does not turn a fast application failure into missing-reply distress', async () => {
        const data = item(),
            base = a.key(data);
        await a.acquire(data);
        await a.fail(data);
        await a.tick();
        const model = await read(base);
        expect(model.operator.mode).toBe('ramp');
        expect(model.operator.seenHttp).toBe(0);
        expect(model.operator.seenMissing).toBe(0);
        expect(await redis.zcard(`${base}:pending`)).toBe(0);
    });
    it('enters emergency for a missing reply, preserves the boundary on restart, and needs post-cut replies', async () => {
        const data = item(),
            base = a.key(data);
        await a.acquire(data);
        let model = await read(base);
        model.operator = initialOperator(40);
        model.rate = 40;
        model.operator.knownSafeRate = 36;
        await redis.set(`${base}:model`, JSON.stringify(model));
        const markerKey = (await redis.zrange(`${base}:pending`, 0, -1))[0];
        const marker = JSON.parse((await redis.get(markerKey))!) as { deadline: number };
        marker.deadline = Date.now() - 1;
        await redis.set(markerKey, JSON.stringify(marker));
        await redis.zadd(`${base}:pending`, marker.deadline, markerKey);
        await Promise.all([a.tick(), b.tick()]);
        model = await read(base);
        expect(model.operator.mode).toBe('emergency');
        expect(model.rate).toBe(30);
        expect(model.operator.redZone).toBe(40);
        model.operator.lastErrorAt = Date.now() - 11000;
        model.operator.lastTickAt = Date.now() - 1100;
        await redis.set(`${base}:model`, JSON.stringify(model));
        await b.tick();
        expect((await read(base)).operator.mode).toBe('emergency');
        const postCut = item();
        await sleep(60);
        expect(await a.acquire(postCut)).toBe(0);
        const time = await redis.time();
        const ms = Number(time[0]) * 1000 + Math.floor(Number(time[1]) / 1000);
        await a.observe(postCut.conversationId, `v2:${ms}-0`, postCut.activity.id);
        model = await read(base);
        model.operator.lastTickAt = Date.now() - 1100;
        await redis.set(`${base}:model`, JSON.stringify(model));
        await b.tick();
        expect((await read(base)).operator.mode).toBe('recover');
        expect((await read(base)).operator.redZone).toBe(40);
    });
    it('shares expiry of a 2.2.0 boundary across workers and honors a live override', async () => {
        const data = item(),
            base = a.key(data);
        await a.acquire(data);
        const model = await read(base);
        const time = await redis.time();
        const now = Number(time[0]) * 1000 + Math.floor(Number(time[1]) / 1000);
        model.operator = {
            ...initialOperator(38),
            mode: 'recover',
            lastTickAt: now - 2000,
            emergencyCutAt: now - 60000,
            knownSafeRate: 40,
            emergencyCeiling: 40,
            redZone: 40
        };
        model.rate = 38;
        await redis.set(`${base}:model`, JSON.stringify(model));
        await redis.set(
            `${base}:settings`,
            JSON.stringify({ revision: 1, overrides: { emergencyProtectionMs: 30000 } })
        );
        await demand(base, 60);
        const config = new ConfigService({
            BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
            BOT_ADAPTIVE_ENABLED: true
        });
        const worker = new AdaptiveDelivery(redis, config, prefix);
        await Promise.all([worker.tick(), b.tick()]);
        const recovered = await read(base);
        expect(recovered.operator).toMatchObject({ mode: 'probe', rate: 40, redZone: null, emergencyCeiling: null });
        expect(recovered.rate).toBe(40);
    });

    it('upgrades old models at cold start without inventing healthy evidence and retains a rollback snapshot', async () => {
        const data = item(),
            base = a.key(data),
            old = { ...initialModel(90), successes: 300 };
        await redis.set(`${base}:model`, JSON.stringify(old));
        await a.acquire(data);
        const model = await read(base);
        expect(model.rate).toBe(20);
        expect(model.operator.knownSafeRate).toBe(0);
        expect(model.successes).toBe(300);
        expect(JSON.parse((await redis.get(`${base}:model:pre-operator`))!)).toEqual(old);
    });
    it('backs up the original model when a completed cohort wins the first upgrade', async () => {
        const data = item(),
            base = a.key(data),
            old = initialModel(90);
        const window = Math.floor(Date.now() / 2000) - 2;
        const cohort = `${base}:cohort:${window}`;
        await redis.set(`${base}:model`, JSON.stringify(old));
        await redis.zadd(`${prefix}:adaptive:v1:registry`, Date.now(), base);
        await redis.set(
            cohort,
            JSON.stringify({
                window,
                windowMs: 2000,
                sent: 1,
                done: 1,
                ok: 1,
                failed: 0,
                skipped: 0,
                latencySum: 500,
                allowanceSum: 90,
                demand: 0
            })
        );
        await redis.zadd(`${base}:cohorts`, window, cohort);
        await Promise.all([a.tick(), b.tick()]);
        expect((await read(base)).operator).toBeDefined();
        expect(JSON.parse((await redis.get(`${base}:model:pre-operator`))!)).toEqual(old);
        expect(await redis.exists(cohort)).toBe(0);
    });
});
