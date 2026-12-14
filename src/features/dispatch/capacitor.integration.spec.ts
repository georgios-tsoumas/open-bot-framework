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
    async function outcome(permit: FusePermit, trip: boolean) {
        const id = prefix + ':' + randomUUID(),
            owner = randomUUID();
        await redis.mset(id, 'started', id + ':owner', owner);
        const send = () =>
            RedisCommands.recordAttemptOutcome.execute(
                redis,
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
                trip ? '1' : '0'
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
        const deployment = new ConfigService({ BOT_ADAPTIVE_ENABLED: true });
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
    it('clamps the next permit globally before a tick and cannot unlock on old ACKs or replies', async () => {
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
