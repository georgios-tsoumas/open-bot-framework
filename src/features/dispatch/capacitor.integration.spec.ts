import type { AdaptiveModel } from './adaptive-policy';
import { AdmissionWakeups } from './admission-wakeups';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import Redis from 'ioredis';
import { AdaptiveDelivery, AdaptiveDispatch, FusePermit } from './adaptive-delivery';
import { RedisCommands } from '../redis/redis-commands';

const integration = process.env.OBF_TEST_REDIS_URI ? describe : describe.skip;
integration('shared Capacitor fuse', () => {
    let redis: Redis, peer: Redis, a: AdaptiveDelivery, b: AdaptiveDelivery, prefix: string;
    const config = new ConfigService({
        BOT_ADAPTIVE_STRATEGY: 'capacitor',
        BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
        BOT_ADAPTIVE_ENABLED: true,
        BOT_ADAPTIVE_INITIAL_RATE: 50
    });
    const item = (id = 'one'): AdaptiveDispatch => ({
        endpoint: 'http://unused.invalid',
        botConnectionId: id,
        conversationId: randomUUID(),
        activity: { type: 'message', id: randomUUID() }
    });
    beforeEach(() => {
        redis = new Redis(process.env.OBF_TEST_REDIS_URI!);
        peer = redis.duplicate();
        prefix = 'fuse-' + randomUUID();
        a = new AdaptiveDelivery(redis, config, prefix);
        b = new AdaptiveDelivery(peer, config, prefix);
    });
    afterEach(async () => {
        const keys = await redis.keys(prefix + ':*');
        if (keys.length) await redis.del(...keys);
        await Promise.all([redis.quit(), peer.quit()]);
    });
    async function admit(worker: AdaptiveDelivery, data: AdaptiveDispatch) {
        const permit: FusePermit = {};
        for (let i = 0; i < 20; i++) {
            const wait = await worker.acquire(data, false, 0, permit);
            if (!wait) return permit;
            await sleep(wait);
        }
        throw new Error('test admission timed out');
    }
    async function outcome(permit: FusePermit, trip: boolean, client = redis) {
        const id = prefix + ':' + randomUUID(),
            owner = randomUUID();
        await redis.mset(id, 'started', id + ':owner', owner);
        const send = () =>
            RedisCommands.recordAttemptOutcome.execute(
                client,
                id,
                id + ':retry',
                id + ':owner',
                trip ? 'retrying' : 'acknowledged',
                600,
                0,
                trip ? 'rejected' : 'acknowledged',
                owner,
                permit.base!,
                permit.generation!,
                trip ? '1' : '0',
                permit.threshold!,
                permit.windowMs!,
                permit.ackRequest ?? ''
            );
        expect(await send()).toBe(1);
        return send;
    }
    async function reply(d: AdaptiveDispatch) {
        const [s, us] = await redis.time();
        await b.observe(
            d.conversationId,
            'v2:' + (Number(s) * 1000 + Math.floor(Number(us) / 1000)) + '-0',
            d.activity.id
        );
    }
    it('switches a single bot live, preserving pending replies and separate controller state across workers', async () => {
        const deployment = new ConfigService({
            BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
            BOT_ADAPTIVE_ENABLED: true
        });
        const worker = () => new AdaptiveDelivery(peer, deployment, prefix);
        const first = item(),
            stale = worker();
        const base = stale.key(first);
        const load = async () => JSON.parse((await redis.get(base + ':model'))!) as AdaptiveModel;
        await admit(stale, first);
        const old = await load();
        Reflect.deleteProperty(old.tuning!, 'controller'); // A 2.2.1 worker wrote this model.
        old.rate = old.operator!.rate = 37;
        old.operator!.knownSafeRate = 35;
        await redis.set(base + ':model', JSON.stringify(old));
        const setMode = async (revision: number, controller: string) =>
            redis.set(base + ':settings', JSON.stringify({ revision, overrides: { controller } }));
        await setMode(1, 'capacitor');
        const next = item(),
            fresh = worker();
        expect((await admit(fresh, next)).base).toBe(base);
        expect(await load()).toMatchObject({
            rate: 20,
            alternateOperator: { rate: 37 },
            tuning: { controller: 'capacitor' }
        });
        expect(await redis.zcard(base + ':pending')).toBe(2);
        expect((await admit(fresh, item('other'))).base).toBeUndefined();
        await reply(first);
        expect(await redis.hget(base + ':operator-signals', 'confirmed')).toBe('1');
        expect(await redis.hget(base + ':capacitor-signals', 'confirmed')).toBeNull();
        await fresh.tick();
        const saved = await load();
        expect(saved.capacitor).toBeDefined();
        await setMode(2, 'operator');
        expect((await admit(worker(), item())).base).toBeUndefined();
        expect(await load()).toMatchObject({
            rate: 37,
            operator: { knownSafeRate: 35 },
            tuning: { controller: 'operator' }
        });
        await reply(next);
        expect(await redis.hget(base + ':capacitor-signals', 'confirmed')).toBe('1');
        await setMode(3, 'capacitor');
        await admit(worker(), item());
        expect(await load()).toMatchObject({ rate: saved.rate, capacitor: saved.capacitor });
    });
    it('shares a rolling count across workers, tolerates 20 failures and trips on the 21st', async () => {
        const first = await admit(a, item()),
            second = await admit(b, item());
        const key = first.base + ':fuse';
        expect(first).toMatchObject({ threshold: 20, windowMs: 10000 });
        const repeat = await outcome(first, true);
        await repeat();
        expect(await redis.zcard(key + ':faults')).toBe(1);
        // Distinct receipts can arrive concurrently and within the same millisecond.
        await Promise.all(
            Array.from({ length: 19 }, (_, i) => (i % 2 ? outcome(first, true) : outcome(second, true, peer)))
        );
        expect(await redis.zcard(key + ':faults')).toBe(20);
        expect(await redis.exists(key)).toBe(0);
        const isolated = await admit(a, item('other'));
        await outcome(isolated, true);
        expect(await redis.exists(key)).toBe(0);
        await a.tick();
        expect(a.snapshot().some(s => s.capacitor?.fuseFailures === 20)).toBe(true);
        await outcome(second, true, peer);
        expect(await redis.hget(key, 'trip')).toBeTruthy();
        expect(await redis.exists(key + ':faults')).toBe(0);
        expect(await redis.exists(isolated.base + ':fuse')).toBe(0);
        const last = await redis.hget(key, 'last');
        await sleep(5);
        await outcome(first, true);
        expect(Number(await redis.hget(key, 'last'))).toBeGreaterThan(Number(last));
    });
    it('ages individual failures out of a custom rolling window and expires idle counters', async () => {
        const data = item(),
            base = a.key(data),
            key = base + ':fuse';
        await redis.set(
            base + ':settings',
            JSON.stringify({ revision: 1, overrides: { capacitorFuseThreshold: 2, capacitorFuseWindowSeconds: 1 } })
        );
        const permit = await admit(a, data);
        expect(permit).toMatchObject({ threshold: 2, windowMs: 1000 });
        await outcome(permit, true);
        await outcome(permit, true);
        const [oldest] = await redis.zrange(key + ':faults', 0, 0);
        await redis.zincrby(key + ':faults', -1000, oldest);
        await outcome(permit, true);
        expect(await redis.exists(key)).toBe(0);
        expect(await redis.zcard(key + ':faults')).toBe(2);
        await sleep(1050);
        expect(await redis.exists(key + ':faults')).toBe(0);
        await outcome(permit, true);
        expect(await redis.exists(key)).toBe(0);
    });
    it('with zero tolerance clamps the next permit globally and cannot unlock on old ACKs or replies', async () => {
        await redis.set(
            a.key(item()) + ':settings',
            JSON.stringify({ revision: 1, overrides: { capacitorFuseThreshold: 0 } })
        );
        const before = item(),
            failed = item(),
            next = item(),
            other = item('two');
        const old = await admit(a, before),
            bad = await admit(a, failed);
        const key = bad.base + ':fuse';
        const prev = Number(await redis.hget(bad.base + ':budget', 'lastPermit'));
        const duplicate = await outcome(bad, true);
        const first = await redis.hgetall(key);
        expect(first.trip).toBeTruthy();
        await a.fail(failed, false, true);
        await outcome(old, false);
        await reply(before);
        expect(await redis.hgetall(key)).toEqual(first);
        const p = await admit(b, next);
        const token = Number(await redis.hget(bad.base + ':budget', 'lastPermit'));
        expect(token).toBeGreaterThanOrEqual(prev + 100);
        expect(p.generation).toBe(first.trip);
        expect((await admit(b, other)).generation).toBe('');
        await duplicate();
        expect(await redis.hgetall(key)).toEqual(first);
        await Promise.all([a.tick(), b.tick()]);
        const read = async () =>
            JSON.parse((await redis.get(bad.base + ':model'))!) as { rate: number; operator: { lastTickAt: number } };
        expect((await read()).rate).toBe(10);
        await reply(next);
        expect(await redis.hget(key, 'reply')).toBe('1');
        expect(await redis.hget(key, 'ack')).toBeNull();
        await outcome(p, false);
        expect(await redis.hget(key, 'ack')).toBe('1');
        // Force a due tick while the ten clean seconds have not yet elapsed.
        async function tick() {
            const model = await read();
            model.operator.lastTickAt -= 1100;
            await redis.set(bad.base + ':model', JSON.stringify(model));
            await Promise.all([new AdaptiveDelivery(peer, config, prefix).tick(), a.tick()]);
        }
        await tick();
        expect(await redis.exists(key)).toBe(1);
        await redis.hincrby(key, 'last', -11000);
        const snapshot = await redis.get(bad.base + ':model');
        const stale = await redis.hgetall(key);
        const renewed = await admit(b, item());
        await outcome(renewed, true);
        expect(
            await RedisCommands.commitModel.execute(
                peer,
                bad.base + ':model',
                snapshot!,
                snapshot!,
                60000,
                key,
                stale.trip,
                Number(stale.last),
                '1'
            )
        ).toBe(0);
        await tick();
        expect(await redis.exists(key)).toBe(1);
        await redis.hincrby(key, 'last', -11000);
        await tick();
        expect(await redis.exists(key)).toBe(0);
        await outcome(await admit(a, item()), true);
        expect(await redis.hget(key, 'trip')).not.toBe(first.trip);
        expect(await redis.hmget(key, 'ack', 'reply')).toEqual([null, null]);
    });
    it('recovers with only a fresh POST ACK after the clean interval when reply tracking is off', async () => {
        const first = item(),
            base = a.key(first),
            key = base + ':fuse';
        await redis.set(
            base + ':settings',
            JSON.stringify({ revision: 1, overrides: { requiredReplyTypes: [], capacitorFuseThreshold: 0 } })
        );
        const failed = await admit(a, first);
        await outcome(failed, true);
        await a.fail(first, false, true);
        await a.tick();
        expect(await redis.hget(key, 'trip')).toBeTruthy();
        expect(await redis.zcard(base + ':pending')).toBe(0);
        async function tick() {
            const model = JSON.parse((await redis.get(base + ':model'))!) as AdaptiveModel;
            model.operator!.lastTickAt = Date.now() - 1200;
            await redis.set(base + ':model', JSON.stringify(model));
            await b.tick();
        }
        await redis.hincrby(key, 'last', -11000);
        await tick();
        expect(await redis.exists(key)).toBe(1);
        await redis.hincrby(key, 'last', 11000);
        const next = item();
        const duplicate = await outcome(await admit(b, next), false);
        await duplicate();
        await reply(next);
        await tick();
        expect(await redis.hmget(key, 'ack', 'reply')).toEqual(['1', null]);
        expect(await redis.hmget(base + ':capacitor-signals', 'acked', 'confirmed', 'missing')).toEqual([
            '1',
            null,
            null
        ]);
        await redis.hincrby(key, 'last', -11000);
        await tick();
        expect(await redis.exists(key)).toBe(0);
        const model = JSON.parse((await redis.get(base + ':model'))!) as AdaptiveModel;
        expect(model.capacitor?.ackOnly).toBe(true);
        expect(model.capacitor?.trip).toBeUndefined();
    });
    it('keeps fixed dispatch independent and does not issue a fuse permit', async () => {
        const data = item(),
            base = a.key(data);
        await redis.set(
            base + ':settings',
            JSON.stringify({ revision: 1, overrides: { enabled: false, fixedRate: 40 } })
        );
        expect(await admit(a, data)).toEqual({});
        expect(await redis.exists(base + ':fixed-budget')).toBe(1);
    });
    it('carries only bounded timing credit for queued work and never saves an idle burst', async () => {
        const first = item(),
            queued = item(),
            fresh = item();
        const budget = a.key(first) + ':budget';
        // Use Redis time for a known minimum elapsed interval, independent of host clock skew.
        async function elapsed(ms: number) {
            const [s, us] = await redis.time();
            await redis.hset(budget, 'stamp', Number(s) * 1000 + Math.floor(Number(us) / 1000) - ms, 'tokens', 0);
        }
        expect(await a.acquire(first)).toBe(0);
        await elapsed(-60000);
        expect(await b.acquire(queued)).toBeGreaterThan(0);
        await elapsed(21);
        expect(await b.acquire(queued)).toBe(0);
        const credit = Number(await redis.hget(budget, 'tokens'));
        expect(credit).toBeGreaterThanOrEqual(0.049999);
        expect(credit).toBeLessThanOrEqual(0.25);
        await elapsed(5000);
        expect(await a.acquire(fresh)).toBe(0);
        expect(Number(await redis.hget(budget, 'tokens'))).toBe(0);
    });

    it('promotes only the next FIFO ticket on another worker after an expiry, even if a later request polls first', async () => {
        const sub = peer.duplicate();
        const hints = new AdmissionWakeups(sub, b.admissionChannel);
        const expiring = item(),
            next = item(),
            last = item();
        const promoted = hints.watch(b.request(next));
        const budget = a.key(next) + ':budget';
        try {
            await hints.start();
            await redis.hset(budget, 'stamp', Date.now() + 60000, 'tokens', 0);
            expect(await a.acquire(expiring)).toBeGreaterThan(0);
            expect(await b.acquire(next)).toBeGreaterThan(0);
            expect(await a.acquire(last)).toBeGreaterThan(0);
            const wake = promoted.wait(10000);
            await a.fail(expiring, true);
            await wake;
            await redis.hset(budget, 'stamp', Date.now(), 'tokens', 1);
            expect(await a.acquire(last)).toBeGreaterThan(0);
            expect(await b.acquire(next)).toBe(0);
            expect(await redis.zrange(a.key(next) + ':admission', 0, -1)).toEqual([a.request(last)]);
        } finally {
            promoted.close();
            await hints.stop();
            await sub.quit();
        }
    });
});
