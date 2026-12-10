const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SilentOverload, profileFromEnv } = require('./silent-overload.cjs');
test('delay grows before loss starts; the threshold itself does not drop replies', () => {
    const bot = new SilentOverload();
    assert.deepEqual(
        [12, 16, 24, 32].map(rate => {
            const sample = bot.observe(rate);
            assert.equal(sample.shouldDrop, false);
            return sample.replyMs;
        }),
        [600, 900, 1500, 2100]
    );
});
test('above-threshold loss ramps deterministically and is capped', () => {
    for (const [rate, lost] of [
        [32, 0],
        [40, 30],
        [48, 60],
        [100, 60]
    ]) {
        const bot = new SilentOverload();
        const samples = Array.from({ length: 80 }, () => bot.observe(rate));
        assert.equal(samples.filter(s => s.shouldDrop).length, lost);
    }
    const one = new SilentOverload(),
        two = new SilentOverload();
    assert.deepEqual(
        [12, 40, 48, 60, 16, 33].map(r => one.observe(r)),
        [12, 40, 48, 60, 16, 33].map(r => two.observe(r))
    );
});
test('loss stops when arrivals recover and reply tails remain bounded', () => {
    const bot = new SilentOverload();
    for (let n = 0; n < 80; n++) bot.observe(100);
    const recovered = Array.from({ length: 40 }, () => bot.observe(12));
    assert(recovered.every(s => !s.shouldDrop));
    assert.equal(recovered.filter(s => s.tail).length, 2);
    assert.equal(Math.max(...recovered.map(s => s.replyMs)), 2400);
    const saturated = Array.from({ length: 40 }, () => bot.observe(1000));
    assert(saturated.every(s => s.replyMs <= 12000));
});
test('thresholds are configurable and invalid profiles fail before traffic', () => {
    const profile = profileFromEnv({
        TEST_SILENT_SLOWDOWN_RPS: '8',
        TEST_SILENT_DROP_RPS: '16',
        TEST_SILENT_MAX_LOSS_RPS: '24',
        TEST_SILENT_MAX_LOSS_FRACTION: '0.5'
    });
    const bot = new SilentOverload(profile);
    assert.equal(Array.from({ length: 20 }, () => bot.observe(24)).filter(s => s.shouldDrop).length, 10);
    for (const env of [
        { TEST_SILENT_DROP_RPS: 'bad' },
        { TEST_SILENT_DROP_RPS: '4' },
        { TEST_SILENT_MAX_LOSS_RPS: '32' },
        { TEST_SILENT_MAX_LOSS_FRACTION: '2' }
    ]) {
        assert.throws(() => profileFromEnv(env));
    }
});
