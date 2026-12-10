// Test-only, deterministic overload profile. All rates are observed arrivals in
// the preceding second, including retries, not users or the controller allowance.
const assert = require('node:assert/strict');
const defaults = Object.freeze({
    slowdownRps: 12,
    dropRps: 32,
    maxLossRps: 48,
    maxLossFraction: 0.75,
    baseReplyMs: 600,
    delayPerExcessRpsMs: 75,
    tailEvery: 20,
    tailMultiplier: 4,
    maxReplyMs: 12000
});
function profileFromEnv(env = {}) {
    const profile = { ...defaults };
    for (const [key, name] of Object.entries({
        slowdownRps: 'TEST_SILENT_SLOWDOWN_RPS',
        dropRps: 'TEST_SILENT_DROP_RPS',
        maxLossRps: 'TEST_SILENT_MAX_LOSS_RPS',
        maxLossFraction: 'TEST_SILENT_MAX_LOSS_FRACTION'
    })) {
        if (env[name] !== undefined) profile[key] = Number(env[name]);
    }
    validate(profile);
    return profile;
}
function validate(p) {
    for (const [key, value] of Object.entries(p)) assert(Number.isFinite(value), `${key} must be finite`);
    assert(p.slowdownRps > 0 && p.dropRps >= p.slowdownRps, 'Drop threshold must be at/above the slowdown threshold');
    assert(p.maxLossRps > p.dropRps, 'Maximum-loss rate must exceed the drop threshold');
    assert(p.maxLossFraction > 0 && p.maxLossFraction <= 1, 'Maximum loss fraction must be in (0, 1]');
    assert(p.baseReplyMs > 0 && p.delayPerExcessRpsMs >= 0, 'Invalid reply delay');
    assert(Number.isInteger(p.tailEvery) && p.tailEvery > 0 && p.tailMultiplier >= 1, 'Invalid tail configuration');
    assert(p.maxReplyMs >= p.baseReplyMs, 'Maximum reply delay must cover the base delay');
}
class SilentOverload {
    constructor(profile = defaults) {
        this.profile = { ...profile };
        validate(this.profile);
        this.sequence = 0;
        this.lossBudget = 0;
    }
    observe(arrivalRate) {
        assert(Number.isFinite(arrivalRate) && arrivalRate >= 0, 'Arrival rate must be nonnegative');
        const p = this.profile;
        this.sequence++;
        const lossFraction = Math.min(
            p.maxLossFraction,
            (Math.max(0, arrivalRate - p.dropRps) / (p.maxLossRps - p.dropRps)) * p.maxLossFraction
        );
        // Accumulate fractional loss instead of random sampling: repeated runs
        // receive the same decisions for the same arrival-rate sequence.
        this.lossBudget = lossFraction ? this.lossBudget + lossFraction : 0;
        const shouldDrop = this.lossBudget >= 1;
        if (shouldDrop) this.lossBudget -= 1;
        const tail = this.sequence % p.tailEvery === 0;
        const replyMs = Math.round(
            Math.min(
                p.maxReplyMs,
                (p.baseReplyMs + Math.max(0, arrivalRate - p.slowdownRps) * p.delayPerExcessRpsMs) *
                    (tail ? p.tailMultiplier : 1)
            )
        );
        return { shouldDrop, replyMs, lossFraction, tail };
    }
}
module.exports = { SilentOverload, profileFromEnv, defaults };
