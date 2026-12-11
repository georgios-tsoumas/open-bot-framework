const { test } = require('node:test');
const assert = require('node:assert/strict');
const { arrivalPlan, errorProbability, botBehavior } = require('./fresh-demand-profile.cjs');

test('optional recovery retains the original schedule and restores slow replies after total failure', () => {
    const plan = arrivalPlan(true);
    assert.deepEqual(plan.slice(0,10520), arrivalPlan());
    assert.equal(plan.length, 19520);
    assert.equal(botBehavior(plan.at(-1), 419, true).probability, 1);
    const recovered = botBehavior(plan.at(-1), 420, true);
    assert.equal(recovered.fault, null);
    assert(recovered.replyMs >= 6000 && recovered.replyMs <= 20000);
});
test('offers five total warmup requests, a linear ramp and a sustained 50/s failure stage', () => {
    const p = arrivalPlan();
    assert.deepEqual(
        p.filter(x => x.seconds < 120).map(x => x.seconds),
        [0, 24, 48, 72, 96]
    );
    assert.equal(p.filter(x => x.flow === 'fast').length, 12);
    assert(p.filter(x => x.flow === 'fast').every(x => x.seconds >= 120 && x.seconds < 180));
    assert.equal(p.filter(x => x.seconds >= 300).length, 6000);
    assert.equal(p.length, 10520);
    for (let second = 300; second < 420; second++)
        assert.equal(p.filter(x => x.seconds >= second && x.seconds < second + 1).length, 50);
});
test('faults ramp during minutes two and three and remain total afterwards', () => {
    assert.deepEqual([179, 180, 210, 240, 270, 300, 450].map(errorProbability), [0, 0, 0.25, 0.5, 0.75, 1, 1]);
    let http = 0,
        silent = 0;
    for (const tag of arrivalPlan()) {
        const healthy = botBehavior(tag, 0);
        assert.equal(healthy.fault, null);
        const [low, high] = tag.flow === 'warmup' ? [10000, 12000] : tag.flow === 'fast' ? [200, 300] : [6000, 20000];
        assert(healthy.replyMs >= low && healthy.replyMs <= high);
        const failed = botBehavior(tag, 300);
        if (failed.fault === '502') http++;
        else if (failed.fault === 'silent') silent++;
    }
    assert.equal(http + silent, 10520);
    assert(http / (http + silent) > 0.47 && http / (http + silent) < 0.53);
});
