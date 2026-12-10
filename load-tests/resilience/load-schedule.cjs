const assert = require('node:assert/strict');
const fiveMinutePhases = Object.freeze(
    [10, 50, 100, 20, 100, 10].map((users, index) =>
        Object.freeze({ startSeconds: index * 50, endSeconds: (index + 1) * 50, users })
    )
);
const rollercoasterPhases = Object.freeze(
    [10, 100, 50, 20, 100].map((users, index) =>
        Object.freeze({ startSeconds: index * 60, endSeconds: (index + 1) * 60, users })
    )
);
function validateSchedule(phases, seconds, maxUsers) {
    assert(phases.length && phases[0].startSeconds === 0, 'Schedule must start at zero');
    let end = 0;
    for (const phase of phases) {
        assert(phase.startSeconds === end && phase.endSeconds > end, 'Phases must be contiguous and increasing');
        assert(Number.isInteger(phase.users) && phase.users >= 0 && phase.users <= maxUsers, 'Invalid scheduled users');
        end = phase.endSeconds;
    }
    assert(end === seconds, 'Schedule must cover exactly the workload duration');
}
function phaseAt(phases, elapsedSeconds) {
    return phases.find(phase => elapsedSeconds >= phase.startSeconds && elapsedSeconds < phase.endSeconds);
}
module.exports = { fiveMinutePhases, rollercoasterPhases, validateSchedule, phaseAt };
