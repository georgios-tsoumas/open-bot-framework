const test = require('node:test');
const assert = require('node:assert/strict');
const { profile, plan, behavior } = require('./operator-workload.cjs');
test('demand falls while bot capacity stays fixed; all offered requests are explicit', () => {
    const w = profile('mixed');
    const arrivals = plan(w);
    assert.equal(arrivals.length, 21000);
    assert.deepEqual(w.phases.map(p => p.rate), [20, 50, 30, 30]);
    assert(w.phases.every(p => p.capacity === 38));
    assert.equal(arrivals.filter(a => a.at >= 540000).length, 1800);
});
test('legitimate slow responses stay within 5–20s and do not fail below capacity', () => {
    for (let id = 0; id < 1000; id++) {
        const r = behavior(profile('mixed'), { id }, 100000, 38, 101);
        assert.equal(r.fault, null); assert(r.replyMs >= 5000 && r.replyMs <= 20000);
    }
});
test('faults depend on offered bot pressure, not on the controller identity', () => {
    for (const kind of ['502', 'silent', 'mixed']) {
        const w = profile(kind);
        const a = behavior(w, { id: 12 }, 100000, 39, 101);
        assert(a.fault); assert.deepEqual(a, behavior(w, { id: 12 }, 100000, 39, 101));
        assert.equal(behavior(w, { id: 12 }, 100000, 38, 101).fault, null);
    }
});
