const test = require('node:test');
const assert = require('node:assert/strict');
const { initialOperator, operate } = require('./operator-policy.cjs');
const observe = (now, extra = {}) => ({ now, demand: 50, waiting: 100, httpErrors: 0, missingTimeouts: 0, ...extra });
test('initial ramp adds 2 msg/s each second, stopping at demand plus 5', () => {
    let s = initialOperator(20);
    s = operate(s, observe(0));
    for (let second = 1; second <= 18; second++) {
        s = operate(s, observe(second * 1000));
        assert.equal(s.rate, Math.min(55, 20 + 2 * second));
    }
    assert.equal(operate(s, observe(100000)).rate, 55);
});
test('literal operator dialogue: clean first hold resumes ramp; continued second burst cuts immediately', () => {
    let s = initialOperator(20);
    for (let second = 0; second <= 12; second++) s = operate(s, observe(second * 1000));
    assert.equal(s.rate, 44);
    s = operate(s, observe(12000, { httpErrors: 2 }));
    assert.equal(s.nextAt, 17000);
    s = operate(s, observe(17000)); assert.equal(s.mode, 'ramp');
    s = operate(s, observe(20000, { httpErrors: 0 })); assert.equal(s.rate, 50);
    s = operate(s, observe(20000, { httpErrors: 5 })); assert.equal(s.nextAt, 30000);
    s = operate(s, observe(23000, { httpErrors: 4 })); assert.equal(s.rate, 48);
    s = operate(s, observe(25000, { httpErrors: 1 }));
    s = operate(s, observe(28000)); assert.equal(s.rate, 46);
    s = operate(s, observe(30000, { httpErrors: 1 }));
    s = operate(s, observe(33000)); assert.equal(s.rate, 44);
});
test('an error batch holds the current rate five seconds, then two clean seconds before probing', () => {
    let s = { ...initialOperator(44), mode: 'probe' };
    s = operate(s, observe(0, { httpErrors: 2 }));
    assert.equal(s.rate, 44); assert.equal(s.mode, 'hold');
    s = operate(s, observe(4999)); assert.equal(s.mode, 'hold');
    s = operate(s, observe(5000)); assert.equal(s.rate, 44); assert.equal(s.mode, 'probe');
    s = operate(s, observe(6999)); assert.equal(s.rate, 44);
    s = operate(s, observe(7000)); assert.equal(s.rate, 46);
});
test('persistent HTTP errors follow the stated 48, 46, 44 staircase', () => {
    let s = { ...initialOperator(50), mode: 'probe' };
    s = operate(s, observe(0, { httpErrors: 5 }));
    s = operate(s, observe(1000, { httpErrors: 4 }));
    s = operate(s, observe(5000)); assert.equal(s.rate, 48);
    s = operate(s, observe(6000, { httpErrors: 1 }));
    s = operate(s, observe(10000)); assert.equal(s.rate, 46);
    s = operate(s, observe(11000, { httpErrors: 1 }));
    s = operate(s, observe(15000)); assert.equal(s.rate, 44);
    s = operate(s, observe(20000)); assert.equal(s.mode, 'probe');
    s = operate(s, observe(22000)); assert.equal(s.rate, 46);
});
test('near the limit, clean probes are additive +2 every two seconds', () => {
    let s = { ...initialOperator(38), mode: 'probe', nextAt: 2000 };
    s = operate(s, observe(1000)); assert.equal(s.rate, 38);
    s = operate(s, observe(2000)); assert.equal(s.rate, 40);
    s = operate(s, observe(3000)); assert.equal(s.rate, 40);
    s = operate(s, observe(4000)); assert.equal(s.rate, 42);
});
test('low demand does not erode the working rate', () => {
    let s = { ...initialOperator(38), mode: 'probe' };
    for (let now = 0; now <= 120000; now += 1000) s = operate(s, observe(now, { demand: 1/60, waiting: 0 }));
    assert.equal(s.rate, 38);
});
test('emergency operation refuses to invent unspecified timing', () => {
    assert.throws(() => operate(initialOperator(55), observe(0, { missingTimeouts: 1 })), /explicitly specified/);
});
const emergency = { cutIntervalMs: 5000, stableMs: 10000, requirePostCutReplies: true };
test('missing replies cut 10 immediately and old timeouts can cause another cut after five seconds', () => {
    let s = { ...initialOperator(55), knownSafeRate: 38 };
    s = operate(s, observe(1000, { missingTimeouts: 1 }), emergency);
    assert.equal(s.rate, 45); assert.equal(s.redZone, 55); assert.equal(s.emergencyCeiling, 38);
    s = operate(s, observe(2000, { missingTimeouts: 40 }), emergency); assert.equal(s.rate, 45);
    s = operate(s, observe(6000), emergency); assert.equal(s.rate, 35);
    s = operate(s, observe(7000, { missingTimeouts: 40 }), emergency);
    s = operate(s, observe(11000), emergency); assert.equal(s.rate, 25);
});
test('emergency exit needs ten clean seconds AND a post-cut actual reply', () => {
    let s = { ...initialOperator(55), knownSafeRate: 38 };
    s = operate(s, observe(1000, { missingTimeouts: 1 }), emergency);
    s = operate(s, observe(10000, { postCutReplies: 10 }), emergency); assert.equal(s.mode, 'emergency');
    s = operate(s, observe(11000, { postCutReplies: 0 }), emergency); assert.equal(s.mode, 'emergency');
    s = operate(s, observe(12000, { postCutReplies: 1 }), emergency); assert.equal(s.mode, 'recover');
});
test('recovery stops at the proven zone even with unmet demand and never re-enters the red zone', () => {
    let s = { ...initialOperator(25), mode: 'recover', knownSafeRate: 38, emergencyCeiling: 38, redZone: 55, nextAt: 2000 };
    for (let now = 0; now <= 60000; now += 1000) s = operate(s, observe(now), emergency);
    assert.equal(s.rate, 38);
});
test('continued emergency never goes below the agreed ten-per-second floor', () => {
    let s = initialOperator(55);
    for (let now = 0; now <= 60000; now += 1000) s = operate(s, observe(now, { missingTimeouts: 5 }), emergency);
    assert.equal(s.rate, 10);
});
test('a late timeout after a brief recovery cannot overwrite the known safe rate or red zone', () => {
    let s = { ...initialOperator(12), peakRate: 55, mode: 'recover', knownSafeRate: 38, emergencyCeiling: 38, redZone: 55 };
    s = operate(s, observe(120000, { missingTimeouts: 1 }), emergency);
    assert.equal(s.rate, 10); assert.equal(s.emergencyCeiling, 38); assert.equal(s.redZone, 55);
    s = operate(s, observe(130000, { postCutReplies: 1 }), emergency);
    assert.equal(s.mode, 'recover');
    s = operate(s, observe(132000, { postCutReplies: 1 }), emergency);
    assert.equal(s.rate, 12);
});
