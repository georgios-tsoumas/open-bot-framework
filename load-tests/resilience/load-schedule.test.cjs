const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fiveMinutePhases, rollercoasterPhases, validateSchedule, phaseAt } = require('./load-schedule.cjs');

test('rollercoaster preserves 10 -> 100 -> 50 -> 20 -> 100 at one minute per stage', () => {
    validateSchedule(rollercoasterPhases, 300, 100);
    assert.deepEqual(
        [0, 59.999, 60, 119.999, 120, 180, 240, 299.999].map(t => phaseAt(rollercoasterPhases, t).users),
        [10, 10, 100, 100, 50, 20, 100, 100]
    );
    assert.equal(phaseAt(rollercoasterPhases, 300), undefined);
});
test('five-minute schedule changes at exact boundaries and ends at 300 seconds', () => {
    validateSchedule(fiveMinutePhases, 300, 100);
    assert.deepEqual(
        [0, 49.999, 50, 100, 150, 200, 250, 299.999].map(t => phaseAt(fiveMinutePhases, t).users),
        [10, 10, 50, 100, 20, 100, 10, 10]
    );
    assert.equal(phaseAt(fiveMinutePhases, 300), undefined);
});
test('schedule rejects gaps, overlap, excessive users and duration mismatch', () => {
    for (const phases of [
        [{ startSeconds: 1, endSeconds: 300, users: 10 }],
        [
            { startSeconds: 0, endSeconds: 50, users: 10 },
            { startSeconds: 60, endSeconds: 300, users: 10 }
        ],
        [{ startSeconds: 0, endSeconds: 300, users: 101 }]
    ])
        assert.throws(() => validateSchedule(phases, 300, 100));
    assert.throws(() => validateSchedule(fiveMinutePhases, 301, 100));
});
