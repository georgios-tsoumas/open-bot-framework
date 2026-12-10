/* Test-only minority-tail overload. Thresholds are experiment parameters, not
 * inferred production capacity. No artificial CPU blocking or controller writes. */
const assert = require('node:assert/strict');
const defaults = Object.freeze({
    pressureRps: 30,
    baseReplyMs: 800,
    tailEvery: 5,
    tailReplyMs: 6000,
    deepTailEvery: 50,
    deepTailReplyMs: 11000,
    healthPressureMs: 15000,
    healthTailAgeMs: 4000,
    healthTailCount: 4,
    healthRecoveryMs: 5000,
    replicas: 12
});

class TailOverload {
    constructor(profile = {}) {
        this.profile = { ...defaults, ...profile };
        for (const [key, value] of Object.entries(this.profile)) {
            assert(Number.isFinite(value) && value > 0, `${key} must be positive and finite`);
        }
        for (const key of ['tailEvery', 'deepTailEvery', 'healthTailCount', 'replicas']) {
            assert(Number.isInteger(this.profile[key]), `${key} must be an integer`);
        }
        assert(this.profile.tailEvery >= 3, 'Slow replies must remain a minority');
        assert(this.profile.baseReplyMs > 100, 'Base delay must exceed the jitter amplitude');
        assert(this.profile.deepTailEvery % this.profile.tailEvery === 0, 'Deep tails must be a subset of tails');
        assert(this.profile.tailReplyMs > this.profile.baseReplyMs);
        assert(this.profile.deepTailReplyMs >= this.profile.tailReplyMs);
        this.arrivals = [];
        this.pending = new Map();
        this.sequence = 0;
        this.lastNow = null;
        this.pressureMs = 0;
        this.unhealthy = false;
        this.recoverySince = null;
    }

    advance(now) {
        assert(Number.isFinite(now) && (this.lastNow === null || now >= this.lastNow), 'Clock must be monotonic');
        if (this.lastNow === null) this.lastNow = now;
        const integrate = end => {
            const elapsed = end - this.lastNow;
            this.pressureMs = Math.max(
                0,
                Math.min(
                    this.profile.healthPressureMs * 2,
                    this.pressureMs + elapsed * (this.arrivals.length > this.profile.pressureRps ? 1 : -2)
                )
            );
            this.lastNow = end;
        };
        // Expire arrivals at their actual times, so an idle gap cannot create
        // fictitious sustained pressure or prevent health recovery.
        while (this.arrivals.length && this.arrivals[0] + 1000 <= now) {
            integrate(this.arrivals[0] + 1000);
            this.arrivals.shift();
        }
        integrate(now);
    }

    receive(now, { llm = false } = {}) {
        this.advance(now);
        this.arrivals.push(now);
        const id = ++this.sequence;
        const overloaded = this.arrivals.length > this.profile.pressureRps;
        const tail = !llm && overloaded && id % this.profile.tailEvery === 0;
        const deepTail = tail && id % this.profile.deepTailEvery === 0;
        const jitter = [0, 100, -50, 50, -100][id % 5];
        const replyMs = llm
            ? 10000 + (id % 3) * 1000
            : deepTail
              ? this.profile.deepTailReplyMs
              : tail
                ? this.profile.tailReplyMs
                : this.profile.baseReplyMs + jitter;
        this.pending.set(id, { at: now, tail });
        return { id, replyMs, tail, deepTail, llm, shouldDrop: false, arrivalRate: this.arrivals.length };
    }

    complete(id, now) {
        this.advance(now);
        this.pending.delete(id);
    }

    health(now) {
        this.advance(now);
        const p = this.profile;
        const slowPending = [...this.pending.values()].filter(r => r.tail && now - r.at >= p.healthTailAgeMs).length;
        if (this.pressureMs >= p.healthPressureMs && slowPending >= p.healthTailCount) {
            this.unhealthy = true;
            this.recoverySince = null;
        } else if (this.unhealthy) {
            const quiet = this.arrivals.length <= p.pressureRps && slowPending < p.healthTailCount;
            this.recoverySince = quiet ? (this.recoverySince ?? now) : null;
            if (this.recoverySince !== null && now - this.recoverySince >= p.healthRecoveryMs) this.unhealthy = false;
        }
        return {
            ready: !this.unhealthy,
            status: this.unhealthy ? 503 : 200,
            replicas: p.replicas,
            readyReplicas: p.replicas - Number(this.unhealthy),
            arrivalRate: this.arrivals.length,
            pressureMs: this.pressureMs,
            pending: this.pending.size,
            slowPending
        };
    }
}
module.exports = { TailOverload, defaults };
