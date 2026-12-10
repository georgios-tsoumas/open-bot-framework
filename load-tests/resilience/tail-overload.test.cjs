const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TailOverload } = require('./tail-overload.cjs');

function simulate(rate, seconds, { llmEvery = 0, profile = {} } = {}) {
    const bot = new TailOverload(profile),
        replies = [],
        requests = [],
        health = [];
    const pending = [];
    const tick = now => {
        pending.sort((a, b) => a.done - b.done);
        while (pending[0]?.done <= now) {
            const r = pending.shift();
            bot.complete(r.id, r.done);
            replies.push(r);
        }
    };
    for (let i = 0; i < rate * seconds; i++) {
        const now = (i * 1000) / rate;
        tick(now);
        const r = bot.receive(now, { llm: !!llmEvery && (i + 1) % llmEvery === llmEvery - 1 });
        requests.push(r);
        pending.push({ ...r, done: now + r.replyMs });
        health.push(bot.health(now));
    }
    // Continue actual health sampling through the drain and recovery interval.
    for (let now = seconds * 1000; now <= (seconds + 20) * 1000; now += 100) {
        tick(now);
        health.push(bot.health(now));
    }
    return { bot, requests, replies, health };
}

test('minority tails can fail health while median and all replies remain healthy', () => {
    const r = simulate(50, 40);
    const delays = r.requests.map(x => x.replyMs).sort((a, b) => a - b);
    assert(delays[Math.floor(delays.length * 0.5)] <= 1000);
    assert(delays[Math.floor(delays.length * 0.95)] >= 6000);
    assert(delays[Math.floor(delays.length * 0.99)] >= 10000);
    assert(r.requests.filter(x => x.tail).length < r.requests.length / 2);
    assert(r.health.some(h => h.status === 503 && h.readyReplicas === 11));
    assert(r.health.slice(0, 50 * 15).every(h => h.ready));
    assert.equal(r.replies.length, r.requests.length);
    assert(r.requests.every(r => !r.shouldDrop));
    assert(r.health.at(-1).ready);
    assert.equal(r.health.at(-1).pending, 0);
});

test('lower traffic has no artificial tails or health failures', () => {
    const r = simulate(10, 40);
    assert(r.requests.every(r => !r.tail && r.replyMs <= 1000));
    assert(r.health.every(h => h.ready));
});

test('legitimate 10-12 second replies do not count as pressure tails', () => {
    const r = simulate(50, 40, { llmEvery: 1 });
    assert(r.requests.every(r => r.llm && !r.tail && r.replyMs >= 10000 && r.replyMs <= 12000));
    assert(r.health.every(h => h.ready && h.slowPending === 0));
    assert.equal(r.replies.length, r.requests.length);
});

test('mixed LLM and overload tails remain independently visible and repeatable', () => {
    const a = simulate(50, 40, { llmEvery: 10 }),
        b = simulate(50, 40, { llmEvery: 10 });
    assert.deepEqual(a.requests, b.requests);
    assert(a.requests.some(r => r.llm));
    assert(a.requests.some(r => r.tail));
    assert(a.requests.some(r => r.deepTail));
    assert(a.health.some(h => !h.ready));
    assert.equal(a.replies.length, a.requests.length);
});

test('invalid profile and backwards time are rejected', () => {
    for (const p of [
        { pressureRps: NaN },
        { tailEvery: 2 },
        { healthTailCount: 0.5 },
        { deepTailEvery: 7 },
        { baseReplyMs: 1 }
    ]) {
        assert.throws(() => new TailOverload(p));
    }
    const bot = new TailOverload();
    bot.receive(100);
    assert.throws(() => bot.health(99));
});
