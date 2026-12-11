const { createHash } = require('node:crypto');

const durationSeconds = 420;
function arrivalPlan(recovery = false) {
    const plan = Array.from({ length: 5 }, (_, i) => ({ seconds: i * 24, flow: 'warmup' }));
    const initial = 5 / 120;
    const acceleration = (50 - initial) / 180;
    const rampCount = Math.floor(initial * 180 + (acceleration * 180 ** 2) / 2);
    for (let n = 1; n <= rampCount; n++) {
        const t = (Math.sqrt(initial ** 2 + 2 * acceleration * n) - initial) / acceleration;
        plan.push({ seconds: 120 + t, flow: 'slow' });
    }
    for (let i = 0; i < 12; i++) plan.push({ seconds: 120 + i * 5 + 1 + ((i * 7) % 29) / 10, flow: 'fast' });
    for (let i = 0; i < 6000; i++) plan.push({ seconds: 300 + i / 50, flow: 'slow' });
    if (recovery) for (let i = 0; i < 9000; i++) plan.push({ seconds: 420 + i / 50, flow: 'slow' });
    return plan.sort((a, b) => a.seconds - b.seconds).map((item, index) => ({ ...item, trace: `fresh-${index}` }));
}
function errorProbability(seconds) {
    if (seconds < 180) return 0;
    return Math.min(1, (seconds - 180) / 120);
}
function botBehavior(tag, seconds, recovery = false) {
    const digest = createHash('sha256').update(`obf-fresh-v1:${tag.trace}`).digest();
    const probability = recovery && seconds >= 420 ? 0 : errorProbability(seconds);
    const failed = digest.readUInt32BE(0) / 2 ** 32 < probability;
    return {
        flow: tag.flow,
        fault: failed ? (digest[4] < 128 ? '502' : 'silent') : null,
        probability,
        replyMs:
            tag.flow === 'warmup'
                ? 10000 + (digest.readUInt32BE(8) % 2001)
                : tag.flow === 'fast'
                  ? 200 + (digest.readUInt32BE(8) % 101)
                  : 6000 + (digest.readUInt32BE(8) % 14001)
    };
}
module.exports = { arrivalPlan, errorProbability, botBehavior, durationSeconds };
