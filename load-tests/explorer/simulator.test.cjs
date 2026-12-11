const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Events, Evidence, simulate, dist } = require('./simulator.cjs');
const { initialModel } = require(path.join(dist, 'src/features/dispatch/adaptive-policy.js'));
const { initialEquilibrium, paceEquilibrium } = require(path.join(dist, 'src/features/dispatch/equilibrium-policy.js'));
const { tuningDefaults } = require(path.join(dist, 'src/features/dispatch/adaptive-tuning.js'));

test('virtual events execute in timestamp and stable insertion order', () => {
    const q = new Events(), got = [];
    for (const [at, id] of [[20, 'a'], [5, 'b'], [20, 'c'], [1, 'd']]) q.push(at, () => got.push(id));
    while (q.heap.length) q.pop().fn();
    assert.deepEqual(got, ['d', 'b', 'a', 'c']);
});
test('unfinished cohorts wait, duplicate completions do not count, retried evidence is skipped', () => {
    const e = new Evidence();
    const a = e.admit(100, 20), b = e.admit(200, 20);
    e.finish(a, 1000, 'ok'); assert.equal(e.read(3000), null);
    assert.equal(e.finish(a, 2000, 'failed'), false);
    e.finish(b, 3100, 'skipped');
    const c = e.read(4000);
    assert.equal(c.ok, 1); assert.equal(c.skipped, 1); assert.equal(c.latencySum, 900);
});
test('lower timing multiplier does not bypass the measured 5% latency veto', () => {
    const m = { ...initialModel(10, 10), tuning: { ...tuningDefaults(), enabled: true, discoveryLatencyMultiplier: 0.5, discoveryMinimumMs: 2000 }, equilibrium: initialEquilibrium(10) };
    Object.assign(m.equilibrium, { baselineMs: 11757, recentMs: 12825, healthySince: 1000, lastSampleWindow: 200, lastDecisionAt: 400000 });
    const o = { now: 486000, window: 243, windowMs: 2000, sent: 60, ok: 60, demand: 100, waiting: 24 };
    assert.equal(paceEquilibrium(m, o).rate, 10);
    const relaxed = { ...m, tuning: { ...m.tuning, latencyTolerancePercent: 15 } };
    assert.ok(paceEquilibrium(relaxed, o).rate > 10);
});
test('quiet slow demand preserves allowance; runs are deterministic and fully accounted', () => {
    const a = simulate({ scenario: 'quiet', seed: 11 });
    assert.equal(a.offered, 8); assert.equal(a.successes, 8); assert.equal(a.failed, 0);
    assert.equal(a.minRate, 20); assert.equal(a.finalRate, 20);
    assert.deepEqual(a, simulate({ scenario: 'quiet', seed: 11 }));
});
test('finite bot responds to load, accounts for all outcomes and preserves the floor', () => {
    const low = simulate({ scenario: 'boundary', seed: 9, durationMs: 45000, capacity: 16 });
    const high = simulate({ scenario: 'boundary', seed: 9, durationMs: 45000, capacity: 1000 });
    assert.ok(low.rejections > 0); assert.equal(high.rejections, 0);
    assert.equal(low.unresolved, 0); assert.equal(low.successes + low.failed, low.offered);
    assert.ok(low.minRate >= 10);
});
test('deadline expiry cannot consume all permits and starve the healthy 10/s floor', () => {
    const r = simulate({ scenario: 'mixed', seed: 2, overrides: { discoveryLatencyMultiplier: 0.5 } });
    assert.ok(r.gateClosed > 100, 'reproduces sustained latency veto');
    assert.ok(r.lastMinuteRps > 9 && r.lastMinuteRps < 11);
    assert.equal(r.unresolved, 0);
});
test('cohort and policy-used pressure fields match actual Redis Lua at virtual timestamps', { skip: !process.env.OBF_EXPLORER_TEST_REDIS }, async () => {
    const uri = process.env.OBF_EXPLORER_TEST_REDIS;
    assert.ok(['127.0.0.1', 'localhost'].includes(new URL(uri).hostname));
    const requireBuild = require('node:module').createRequire(path.join(dist, 'package.json'));
    const Redis = requireBuild('ioredis');
    const scripts = require(path.join(dist, 'src/features/redis/scripts/adaptive.scripts.js'));
    const redis = new Redis(uri), base = `explorer-parity:${randomUUID()}`, e = new Evidence(2000, 317);
    const at = now => `{${Math.floor(now / 1000)},${(now % 1000) * 1000}}`;
    const timed = (lua, now) => lua.replaceAll("redis.call('TIME')", at(now));
    try {
        await redis.set(`${base}:model`, JSON.stringify(initialModel(20, 10)));
        const a = e.admit(100, 20, 3), b = e.admit(300, 20, 2), c = e.admit(2400, 22, 1);
        e.finish(a, 2100, 'ok'); e.finish(b, 2300, 'failed');
        for (const [w, cohort] of e.cohorts) {
            await redis.set(`${base}:cohort:${w}`, JSON.stringify(cohort));
            await redis.zadd(`${base}:cohorts`, w, `${base}:cohort:${w}`);
        }
        for (const [w, s] of e.signals) await redis.hset(`${base}:signal:${w}`, s);
        await redis.zadd(`${base}:admission`, 1, 'request-a');
        await redis.zadd(`${base}:pending`, 32400, 'request-c');
        const now = 6100, timestamp = now + e.offset;
        const raw = await redis.eval(timed(scripts.readCohort, timestamp), 4, `${base}:model`, `${base}:pending`, `${base}:cohorts`, `${base}:budget`, 2000, 'true', 600000);
        assert.deepEqual({ ...JSON.parse(raw[2]), observedWindow: Number(raw[3]) }, e.read(now));
        const pressure = await redis.eval(timed(scripts.readPressure, timestamp), 3, `${base}:model`, `${base}:pending`, `${base}:admission`, 2000, 30000, base, 5000);
        const actual = JSON.parse(pressure[1]), expected = e.pressure(now, 1, 1);
        for (const key of ['now', 'window', 'windowMs', 'sent', 'ok', 'demand', 'waiting', 'pending']) assert.equal(actual[key], expected[key], key);
        // The outstanding second cohort must remain unobservable.
        assert.equal(e.read(now), null); assert.equal(c.done, false);
    } finally { const keys = await redis.keys(`${base}:*`); if (keys.length) await redis.del(...keys); await redis.quit(); }
});
