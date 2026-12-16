import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { AdaptiveDelivery, AdaptiveDispatch } from './adaptive-delivery';
import { AdaptiveModel, initialModel, ReplyObservation } from './adaptive-policy';
import { ReplyPressureObservation } from './reply-pressure-policy';
import { ActivityStoreService } from '../directline/activity-store.service';
import { Activity } from 'botframework-schema';
import { RedisCommands } from '../redis/redis-commands';
import { initialEquilibrium } from './equilibrium-policy';
const integration = process.env.OBF_TEST_REDIS_URI ? describe : describe.skip;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// ConfigService.set also writes process.env. Isolate cases so a previous strategy
// selection cannot make a supposed default-controller test exercise another policy.
const adaptiveEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('BOT_ADAPTIVE_')));
function restoreAdaptiveEnv() {
    for (const key of Object.keys(process.env)) if (key.startsWith('BOT_ADAPTIVE_')) delete process.env[key];
    Object.assign(process.env, adaptiveEnv);
}
integration('adaptive actual-reply correlation and distributed learning', () => {
    let redis: Redis, peer: Redis, prefix: string, a: AdaptiveDelivery, b: AdaptiveDelivery;
    const config = () =>
        new ConfigService({
            BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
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
        restoreAdaptiveEnv();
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
        // Existing loss/cohort tests isolate that policy; guard integration is tested separately.
        c.set('BOT_ADAPTIVE_GUARD_ENABLED', 'false');
        return c;
    };
    const guarded = () => {
        const c = errors();
        c.set('BOT_ADAPTIVE_GUARD_ENABLED', 'true');
        c.set('BOT_ADAPTIVE_REPLY_TIMEOUT_MS', '30000');
        return c;
    };
    it('shares the ten-per-second outage gate and rejects excess admission immediately', async () => {
        const c = guarded();
        c.set('BOT_ADAPTIVE_STRATEGY', 'equilibrium');
        a = new AdaptiveDelivery(redis, c, prefix);
        b = new AdaptiveDelivery(peer, c, prefix);
        const seed = data('outage');
        const m = { ...initialModel(10, 10), equilibrium: { ...initialEquilibrium(10), mode: 'outage' as const } };
        await redis.set(`${a.key(seed)}:model`, JSON.stringify(m));
        const started = Date.now();
        const results = await Promise.all(
            Array.from({ length: 60 }, (_, i) => (i % 2 ? a : b).acquire(data('outage')))
        );
        expect(results.every(x => x === 0 || x === -1)).toBe(true);
        expect(results.filter(x => x === -1).length).toBeGreaterThan(40);
        expect(results.filter(x => x === 0).length).toBeLessThanOrEqual(1 + Math.ceil((Date.now() - started) / 100));
        expect(await a.failFastOutage(seed)).toBe(true);
        const stored = JSON.parse((await redis.get(`${a.key(seed)}:model`))!) as AdaptiveModel;
        expect(stored.rate).toBe(10);
        expect(await redis.zcard(`${a.key(seed)}:admission`)).toBe(0);
    });
    it('collects nonoverlapping completion counts and bounded age evidence from Redis time', async () => {
        const base = `${prefix}:age-test`;
        const time = await redis.time();
        const now = Number(time[0]) * 1000 + Math.floor(Number(time[1]) / 1000);
        const epoch = Math.floor(now / 2000);
        await redis.set(`${base}:model`, JSON.stringify({ rate: 20 }));
        await redis.hset(`${base}:budget`, 'ageHistoryStartedAt', now - 10000);
        await redis.hset(`${base}:signal:${epoch - 1}`, 'sent', 10, 'ok', 7, 'b4', 7, 'a0', 10);
        await redis.hset(`${base}:signal:${epoch - 2}`, 'sent', 10, 'ok', 8, 'b4', 8, 'a0', 10);
        await redis.zadd(`${base}:pending`, (epoch - 2) * 2000 + 30000, 'request');
        const read = async (windowMs = 2000) =>
            JSON.parse(
                (
                    await RedisCommands.readPressure.execute(
                        redis,
                        `${base}:model`,
                        `${base}:pending`,
                        `${base}:admission`,
                        windowMs,
                        30000,
                        base,
                        15000
                    )
                )[1]
            ) as ReplyPressureObservation;
        const observation = await read();
        expect(observation.latestOk).toBe(7);
        expect(observation.ok).toBe(15);
        expect(Object.values(observation.sentAges!).reduce((a, b) => a + b, 0)).toBe(20);
        expect(Object.values(observation.pendingAges!)).toEqual([1]);
        await redis.set(
            `${base}:model`,
            JSON.stringify({ rate: 20, guard: { lastCutAt: now - 1000, lastWindow: -1 } })
        );
        expect((await read()).pendingAges).toEqual({});
        expect((await read()).sentAges).toEqual({});
        expect(Object.values((await read()).allPendingAges!)).toEqual([1]);
        expect(Object.values((await read()).allSentAges!).reduce((a, b) => a + b, 0)).toBe(20);
        // A shorter retention window cannot cover thirty-second pending work.
        expect((await read(100)).sentAges).toBeUndefined();
        expect((await read(100)).allSentAges).toBeUndefined();
        // Nor may an upgrade compare untracked, older pending work to new arrivals.
        await redis.hset(`${base}:budget`, 'ageHistoryStartedAt', now);
        expect((await read()).sentAges).toBeUndefined();
    });
    it('records an actual reply when messages are selected', async () => {
        const defaults = new ConfigService({
            BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
            BOT_ADAPTIVE_ENABLED: 'true'
        });
        a = new AdaptiveDelivery(redis, defaults, prefix);
        b = new AdaptiveDelivery(peer, defaults, prefix);
        const item = data();
        expect(await a.acquire(item)).toBe(0);
        await a.tick();
        await reply(item);
        const base = a.key(item);
        const model = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        expect(model.operator?.mode).toBe('ramp');
        expect(a.strategy).toBe('operator');
        expect(a.operatorEnabled).toBe(true);
        expect(await redis.hget(`${base}:generation:0`, 'ok')).toBe('1');
        expect(await redis.zcard(`${base}:pending`)).toBe(0);
    });
    it.each(['errors', 'latency'] as const)(
        'repairs a persisted 0.1 allowance on admission in %s mode',
        async strategy => {
            const c = new ConfigService({
                BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
                BOT_ADAPTIVE_ENABLED: 'true',
                BOT_ADAPTIVE_STRATEGY: strategy
            });
            a = new AdaptiveDelivery(redis, c, prefix);
            b = new AdaptiveDelivery(peer, c, prefix);
            const item = data(),
                base = a.key(item);
            await redis.set(`${base}:model`, JSON.stringify({ rate: 0.1, successes: 42, failures: 16, cells: {} }));
            expect(await a.acquire(item)).toBe(0);
            const model = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
            expect(model.rate).toBe(10);
            expect(model.minimumRate).toBe(10);
            expect(model.successes).toBe(42);
            expect(model.failures).toBe(16);
            await b.fail(item);
            expect((JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel).rate).toBe(10);
        }
    );
    it.each(['errors', 'latency'] as const)(
        'repairs a registered idle model without completed cohorts in %s mode',
        async strategy => {
            const c = new ConfigService({
                BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
                BOT_ADAPTIVE_ENABLED: 'true',
                BOT_ADAPTIVE_STRATEGY: strategy
            });
            a = new AdaptiveDelivery(redis, c, prefix);
            const item = data();
            await a.acquire(item);
            await a.fail(item, true);
            const base = a.key(item);
            const model = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
            model.rate = 0.1;
            delete model.minimumRate;
            await redis.set(`${base}:model`, JSON.stringify(model));
            await redis.del(`${base}:cohorts`);
            await a.tick();
            expect((JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel).rate).toBe(10);
        }
    );
    it('keeps atomic cross-replica failures above the floor and fences fresh failures at the floor', async () => {
        const c = errors();
        c.set('BOT_ADAPTIVE_REPLY_TIMEOUT_MS', 30000);
        a = new AdaptiveDelivery(redis, c, prefix);
        b = new AdaptiveDelivery(peer, c, prefix);
        let lastGeneration = -1;
        for (let n = 0; n < 12; n++) {
            const item = data();
            const deadline = Date.now() + 3000;
            while (await a.acquire(item)) {
                if (Date.now() > deadline) throw new Error('Admission did not recover after cooldown');
                await sleep(20);
            }
            await b.fail(item);
            const model = JSON.parse((await redis.get(`${a.key(item)}:model`))!) as AdaptiveModel;
            expect(model.rate).toBeGreaterThanOrEqual(10);
            expect(model.errorProbe!.generation).toBeGreaterThan(lastGeneration);
            lastGeneration = model.errorProbe!.generation;
            if (n >= 6) expect(model.rate).toBe(10);
        }
    });
    it('records actual replies once with bounded signal keys, excluding typing and replay', async () => {
        a = new AdaptiveDelivery(redis, guarded(), prefix);
        b = new AdaptiveDelivery(peer, guarded(), prefix);
        const item = data();
        expect(await a.acquire(item)).toBe(0);
        const base = a.key(item);
        const sum = async (field: string) => {
            const keys = await redis.keys(`${base}:signal:*`);
            let total = 0;
            for (const key of keys) {
                total += Number((await redis.hget(key, field)) || 0);
                expect(await redis.pttl(key)).toBeGreaterThan(0);
                expect(await redis.pttl(key)).toBeLessThanOrEqual(3200);
            }
            return total;
        };
        expect(await sum('sent')).toBe(1);
        expect(await sum('ok')).toBe(0);
        await a.acquire({ ...data(), activity: { type: 'typing' } });
        expect(await sum('sent')).toBe(1);
        const cursor = await reply(item);
        await b.observe(item.conversationId, cursor, item.activity.id);
        expect(await sum('ok')).toBe(1);
        expect(await redis.hget(`${base}:generation:0`, 'sent')).toBe('1');
        expect(await redis.hget(`${base}:generation:0`, 'ok')).toBe('1');
        expect(await redis.pttl(`${base}:generation:0`)).toBeGreaterThan(0);
        expect(await redis.pttl(`${base}:generation:0`)).toBeLessThanOrEqual(60000);
        await Promise.all([a.tick(), b.tick()]);
        expect((JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel).rate).toBe(100);
    });
    it('learns newer completed work while an older LLM reply remains pending, then counts its late failure once', async () => {
        a = new AdaptiveDelivery(redis, guarded(), prefix);
        b = new AdaptiveDelivery(peer, guarded(), prefix);
        const slow = data(),
            fast = data();
        await a.acquire(slow);
        await sleep(150);
        await a.acquire(fast);
        await reply(fast);
        await sleep(110);
        await a.tick();
        const base = a.key(slow);
        let model = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        expect(model.successes).toBe(1);
        expect(model.failures).toBe(0);
        expect(await redis.zcard(`${base}:pending`)).toBe(1);
        const key = (await redis.zrange(`${base}:pending`, 0, 0))[0];
        const time = await redis.time();
        const now = Number(time[0]) * 1000 + Math.floor(Number(time[1]) / 1000);
        const marker = JSON.parse((await redis.get(key))!) as { deadline: number };
        marker.deadline = now - 1;
        await redis.set(key, JSON.stringify(marker), 'PX', 60000);
        await redis.zadd(`${base}:pending`, marker.deadline, key);
        await Promise.all([a.tick(), b.tick()]);
        await reply(slow);
        await a.tick();
        model = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        expect(model.successes).toBe(1);
        expect(model.failures).toBe(1);
        expect(model.rate).toBeLessThan(100);
        expect(await redis.hget(`${base}:generation:0`, 'failed')).toBe('1');
    });
    it('rotates its bounded scan past many unfinished cohorts to reach completed evidence', async () => {
        a = new AdaptiveDelivery(redis, guarded(), prefix);
        const item = data();
        await a.acquire(item);
        const base = a.key(item),
            time = await redis.time();
        const epoch = Math.floor((Number(time[0]) * 1000 + Number(time[1]) / 1000) / 100);
        for (let i = 0; i < 70; i++) {
            const key = `${base}:fixture:${i}`,
                complete = i === 69;
            await redis.set(
                key,
                JSON.stringify({
                    window: epoch - 100 + i,
                    windowMs: 100,
                    sent: 10,
                    done: complete ? 10 : 0,
                    ok: complete ? 10 : 0,
                    failed: 0,
                    skipped: 0,
                    latencySum: complete ? 5000 : 0,
                    allowanceSum: 1000,
                    demand: 1
                }),
                'PX',
                60000
            );
            await redis.zadd(`${base}:cohorts`, epoch - 100 + i, key);
        }
        await a.tick();
        await a.tick();
        const model = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        expect(model.successes).toBe(10);
        expect(model.failures).toBe(0);
        expect(await redis.zcard(`${base}:cohorts`)).toBe(70);
    });
    it('commits a provisional recovery probe only once across replicas', async () => {
        const c = guarded();
        c.set('BOT_ADAPTIVE_WINDOW_MS', 1000);
        a = new AdaptiveDelivery(redis, c, prefix);
        b = new AdaptiveDelivery(peer, c, prefix);
        const item = data();
        await a.acquire(item);
        await a.tick();
        const base = a.key(item),
            key = `${base}:model`,
            time = await redis.time();
        const now = Number(time[0]) * 1000 + Math.floor(Number(time[1]) / 1000),
            epoch = Math.floor(now / 1000);
        const m = JSON.parse((await redis.get(key))!) as AdaptiveModel;
        m.guard!.lastWindow = epoch - 1;
        m.recovery!.lastWindow = epoch - 1;
        m.recovery!.healthyWindows = 1;
        m.recovery!.lastEvidenceOk = 80;
        await redis.set(key, JSON.stringify(m));
        await redis.hset(`${base}:generation:0`, 'sent', 110, 'ok', 100, 'started', now - 10000);
        for (let offset = 0; offset <= 3; offset++)
            await redis.hset(`${base}:signal:${epoch - offset}`, 'sent', 100, 'ok', 100, 'demand', 1, 'b1', 100);
        await Promise.all([a.tick(), b.tick()]);
        const next = JSON.parse((await redis.get(key))!) as AdaptiveModel;
        expect(next.rate).toBeCloseTo(108); // Eight additional requests over the one-second feedback horizon.
        expect(next.recovery?.probeBudget).toBe(8);
        expect(next.errorProbe?.generation).toBe(1);
        expect(next.successes).toBe(0);
    });
    it('allows a legitimate twelve-second reply and does not age it before the grace period', async () => {
        a = new AdaptiveDelivery(redis, guarded(), prefix);
        b = new AdaptiveDelivery(peer, guarded(), prefix);
        const item = data();
        await a.acquire(item);
        const base = a.key(item);
        const key = (await redis.zrange(`${base}:pending`, 0, 0))[0];
        const marker = JSON.parse((await redis.get(key))!) as { started: number; deadline: number };
        marker.started -= 12000;
        marker.deadline -= 12000;
        await redis.set(key, JSON.stringify(marker), 'PX', 60000);
        await redis.zadd(`${base}:pending`, marker.deadline, key);
        await a.tick();
        let model = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        expect(model.guard?.agedPending).toBe(0);
        expect(model.failures).toBe(0);
        await reply(item);
        await sleep(110);
        await a.tick();
        model = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        expect(model.successes).toBe(1);
        expect(model.failures).toBe(0);
    });
    it('commits one shared age-pressure reduction and excludes pre-cut pending work from repeated cuts', async () => {
        const c = guarded();
        c.set('BOT_ADAPTIVE_WINDOW_MS', 1000);
        a = new AdaptiveDelivery(redis, c, prefix);
        b = new AdaptiveDelivery(peer, c, prefix);
        const first = data();
        const base = a.key(first);
        for (let i = 0; i < 5; i++) {
            expect(await a.acquire(i ? data() : first)).toBe(0);
            await sleep(12);
        }
        await a.tick();
        const key = `${base}:model`;
        const model = JSON.parse((await redis.get(key))!) as AdaptiveModel;
        model.guard!.lastWindow = -1;
        model.guard!.warningWindows = 1;
        // Place four pending deadlines in the 15-30 second age band, none expired.
        const time = await redis.time();
        const now = Number(time[0]) * 1000 + Math.floor(Number(time[1]) / 1000);
        const epoch = Math.floor(now / 1000);
        model.guard!.lastWindow = epoch - 1;
        await redis.set(key, JSON.stringify(model));
        for (const pending of await redis.zrange(`${base}:pending`, 0, 3))
            await redis.zadd(`${base}:pending`, now + 14000, pending);
        for (let offset = 0; offset <= 3; offset++)
            await redis.hset(`${base}:signal:${epoch - offset}`, 'sent', '100', 'demand', '1');
        await Promise.all([a.tick(), b.tick()]);
        let next = JSON.parse((await redis.get(key))!) as AdaptiveModel;
        expect(next.rate).toBe(85);
        expect(next.guard?.retreats).toBe(1);
        expect(await a.acquire(data())).toBeGreaterThan(0);
        expect(next.failures).toBe(0);
        await sleep(1100);
        await Promise.all([a.tick(), b.tick()]);
        next = JSON.parse((await redis.get(key))!) as AdaptiveModel;
        expect(next.guard?.agedPending).toBe(0);
        expect(next.rate).toBe(85);
        expect(next.failures).toBe(0);
    });
    it('starts a guard hold on explicit failure so old pending pressure cannot compound the cut', async () => {
        a = new AdaptiveDelivery(redis, guarded(), prefix);
        const item = data();
        await a.acquire(item);
        await a.tick();
        await a.fail(item);
        const model = JSON.parse((await redis.get(`${a.key(item)}:model`))!) as AdaptiveModel;
        expect(model.rate).toBe(70);
        expect(model.guard!.holdUntil - model.guard!.lastCutAt).toBeGreaterThanOrEqual(6000);
        expect(model.guard?.growthAllowed).toBe(false);
        expect(model.guard?.warningWindows).toBe(0);
    });
    it('can disable a persisted guard without leaving error-only probes frozen', async () => {
        const c = guarded();
        c.set('BOT_ADAPTIVE_MIN_REPLIES', 1);
        a = new AdaptiveDelivery(redis, c, prefix);
        const item = data();
        await a.acquire(item);
        await a.tick();
        const base = a.key(item);
        const cohort = (await redis.zrange(`${base}:cohorts`, 0, 0))[0];
        const raw = JSON.parse((await redis.get(cohort))!) as ReplyObservation & { done: number };
        raw.demand = 1;
        raw.sent = 10;
        raw.done = 10;
        raw.ok = 10;
        raw.latencySum = 5000;
        raw.allowanceSum = 1000;
        await redis.set(cohort, JSON.stringify(raw));
        c.set('BOT_ADAPTIVE_GUARD_ENABLED', 'false');
        b = new AdaptiveDelivery(peer, c, prefix);
        await sleep(110);
        await b.tick();
        const model = JSON.parse((await redis.get(`${base}:model`))!) as AdaptiveModel;
        expect(model.guard).toBeUndefined();
        expect(model.recovery).toBeUndefined();
        expect(model.rate).toBe(125);
    });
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
        expect(recovered.rate).toBe(10); // Learned recommendations cannot override the admission floor.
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
        const deadlineClock = await redis.time();
        const expiredDeadline = Number(deadlineClock[0]) * 1000 + Math.floor(Number(deadlineClock[1]) / 1000) - 100;
        expect(await a.acquire(extra, false, expiredDeadline)).toBeGreaterThan(0);
        expect(await redis.zcard(`${base}:admission`)).toBe(0);
        expect(await redis.zcard(`${base}:pending`)).toBe(0);
    });
    it('defaults to operator probing and validates strategy controls', () => {
        expect(new AdaptiveDelivery(redis, new ConfigService(), prefix).strategy).toBe('operator');
        expect(new AdaptiveDelivery(redis, new ConfigService(), prefix).guardEnabled).toBe(false);
        for (const [key, value] of [
            ['BOT_ADAPTIVE_STRATEGY', 'other'],
            ['BOT_ADAPTIVE_GROWTH_PERCENT', 0],
            ['BOT_ADAPTIVE_BACKOFF_PERCENT', 100],
            ['BOT_ADAPTIVE_HEALTHY_WINDOWS', 0],
            ['BOT_ADAPTIVE_GUARD_ENABLED', 'maybe'],
            ['BOT_ADAPTIVE_SLOW_REPLY_GRACE_MS', 0],
            ['BOT_ADAPTIVE_CAPACITY_TTL_MS', 999],
            ['BOT_ADAPTIVE_CAPACITY_TTL_MS', 86400001]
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
    it.each(['operator', 'capacitor'])('only penalizes an unanswered message under %s', async strategy => {
        const cfg = new ConfigService({
            BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
            BOT_ADAPTIVE_ENABLED: true,
            BOT_ADAPTIVE_STRATEGY: strategy,
            BOT_ADAPTIVE_WINDOW_MS: 100,
            BOT_ADAPTIVE_REPLY_TIMEOUT_MS: 300
        });
        const sender = new AdaptiveDelivery(redis, cfg, prefix);
        const observer = new AdaptiveDelivery(peer, cfg, prefix);
        const msg = data('required'),
            silent = data('optional'),
            base = sender.key(silent);
        expect(await sender.acquire(msg)).toBe(0);
        const mixed = data('required', msg.conversationId);
        mixed.activity.type = 'event';
        for (const type of [
            'event',
            'messageReaction',
            'conversationUpdate',
            'invoke',
            'installationUpdate',
            'custom',
            undefined
        ]) {
            const d = data('optional', silent.conversationId);
            d.activity.type = type;
            await sleep(55);
            expect(await sender.acquire(d)).toBe(0);
            expect(await redis.zcard(base + ':pending')).toBe(0);
            if (type === 'event') expect(await sender.acquire(mixed)).toBe(0);
        }
        await sleep(410);
        await Promise.all([sender.tick(), observer.tick()]);
        const signals = ':' + strategy + '-signals';
        expect(await redis.hmget(base + signals, 'missing', 'confirmed')).toEqual([null, null]);
        expect(await redis.zcard(base + ':cohorts')).toBe(0);
        expect(await redis.get(sender.request(mixed))).toBeNull();
        const m = JSON.parse((await redis.get(base + ':model'))!) as AdaptiveModel;
        expect(m.operator?.mode).not.toBe('emergency');
        expect(m.failures).toBe(0);
        expect(await redis.hget(sender.key(msg) + signals, 'missing')).toBe('1');
        const required = JSON.parse((await redis.get(sender.key(msg) + ':model'))!) as AdaptiveModel;
        expect(required.operator?.mode).toBe('emergency');
    });
    it('keeps unlisted activities out of message correlation and ignores late optional callbacks', async () => {
        const event = data(),
            msg = data('one', event.conversationId),
            base = a.key(msg);
        event.activity.type = 'event';
        expect(await a.acquire(event)).toBe(0);
        await sleep(14);
        expect(await b.acquire(msg)).toBe(0);
        const cursor = await reply(event);
        await b.observe(event.conversationId, cursor, event.activity.id);
        expect(await redis.zrange(base + ':pending', 0, -1)).toEqual([a.request(msg)]);
        await reply(msg);
        const late = data('late');
        late.activity.type = 'invoke';
        expect(await a.acquire(late)).toBe(0);
        await b.observe(late.conversationId, 'v2:' + (Date.now() + 1000) + '-0', late.activity.id);
        await sleep(225);
        await reply(late);
        await a.tick();
        const m = JSON.parse((await redis.get(base + ':model'))!) as AdaptiveModel;
        expect(m.successes).toBe(1);
        expect(m.failures).toBe(0);
        expect(await redis.zcard(a.key(late) + ':cohorts')).toBe(0);
    });
    it('matches a configured named event only, preserving transport failures on unlisted activities', async () => {
        const event = data(),
            failed = data('failed'),
            like = data('one', event.conversationId);
        event.activity.type = 'event';
        event.activity.name = 'webchat/join';
        failed.activity.type = 'messageReaction';
        like.activity.type = 'event';
        like.activity.name = 'webchat/reaction';
        const cfg = new ConfigService({ BOT_ADAPTIVE_ENABLED: true, BOT_ADAPTIVE_WINDOW_MS: 100 });
        a = new AdaptiveDelivery(redis, cfg, prefix);
        b = new AdaptiveDelivery(peer, cfg, prefix);
        await redis.set(
            a.key(event) + ':settings',
            JSON.stringify({ revision: 1, overrides: { requiredReplyEvents: ['webchat/join'] } })
        );
        expect(await a.acquire(like)).toBe(0);
        expect(await redis.zcard(a.key(event) + ':pending')).toBe(0);
        await sleep(60);
        expect(await a.acquire(event)).toBe(0);
        const [seconds, micro] = await redis.time();
        await b.observe(
            event.conversationId,
            'v2:' + (Number(seconds) * 1000 + Math.floor(Number(micro) / 1000)) + '-0'
        );
        expect(await a.acquire(failed)).toBe(0);
        await b.fail(failed, false, true);
        await sleep(130);
        await a.tick();
        const m = JSON.parse((await redis.get(a.key(event) + ':model'))!) as AdaptiveModel;
        expect(m.successes).toBe(1);
        const f = JSON.parse((await redis.get(a.key(failed) + ':model'))!) as AdaptiveModel;
        expect(f.failures).toBe(1);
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
