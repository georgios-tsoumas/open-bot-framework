/* Literal operator policy, ported from the independently tested experiment.
 * One decision per observation tick; error counts describe distinct outcomes
 * since the previous tick, not cumulative historical errors. */
import assert from 'node:assert/strict';
import { tuningFields } from './adaptive-tuning';

export interface OperatorState {
    rate: number;
    peakRate: number;
    mode: 'ramp' | 'ramp-hold' | 'hold' | 'backoff' | 'probe' | 'emergency' | 'recover';
    knownSafeRate: number;
    emergencyCeiling: number | null;
    redZone: number | null;
    nextAt: number;
    persistentErrors: boolean;
    lastTickAt: number | null;
    lastErrorAt: number | null;
    emergencyCutAt: number | null;
    protectionSince?: number;
    emergencyEntries: number;
    rampBursts: number;
    changes: number;
    reason: string;
    seenHttp?: number;
    seenMissing?: number;
    demand?: number;
    waiting?: number;
}
export interface OperatorObservation {
    now: number;
    demand: number;
    waiting: number;
    httpErrors: number;
    missingTimeouts: number;
    confirmedSafeRate: number;
    postCutReplies: number;
}
export const operatorEmergency = { cutIntervalMs: 5000, stableMs: 10000, requirePostCutReplies: true };

export function initialOperator(rate = 20): OperatorState {
    return {
        rate,
        peakRate: rate,
        mode: 'ramp',
        knownSafeRate: 0,
        emergencyCeiling: null,
        redZone: null,
        nextAt: 0,
        persistentErrors: false,
        lastTickAt: null,
        lastErrorAt: null,
        emergencyCutAt: null,
        emergencyEntries: 0,
        rampBursts: 0,
        changes: 0,
        reason: 'initial'
    };
}

export function operate(
    previous: OperatorState,
    observation: OperatorObservation,
    emergency: typeof operatorEmergency | null = null,
    floor = 10,
    protectionMs: number = tuningFields.emergencyProtectionMs.default
): OperatorState {
    const o = observation;
    assert(Number.isFinite(o.now) && Number.isFinite(o.demand) && o.demand >= 0);
    assert(o.now >= (previous.lastTickAt ?? 0), 'Clock must be monotonic');
    const s = { ...previous };
    const elapsed = previous.lastTickAt === null ? 0 : (o.now - previous.lastTickAt) / 1000;
    s.lastTickAt = o.now;
    if (o.confirmedSafeRate > 0) s.knownSafeRate = Math.max(s.knownSafeRate, o.confirmedSafeRate);
    if (s.emergencyCeiling !== null) {
        s.emergencyCeiling = Math.max(floor, s.knownSafeRate || floor);
        // Existing 2.2.0 models already persist the cut time on the shared Redis clock.
        s.protectionSince ??= s.emergencyCutAt ?? o.now;
    }
    const target = Math.max(floor, o.demand + (o.waiting > 0 ? 5 : 0));
    function setRate(rate: number, reason: string) {
        s.rate = Math.max(floor, rate);
        s.peakRate = Math.max(s.peakRate ?? previous.rate, s.rate);
        s.reason = reason;
        if (s.rate !== previous.rate) s.changes++;
        if (s.rate < previous.rate && s.emergencyCeiling !== null) s.protectionSince = o.now;
    }
    function expireProtection() {
        if (s.protectionSince === undefined || o.now - s.protectionSince < protectionMs) return;
        s.emergencyCeiling = null;
        s.redZone = null;
        s.peakRate = s.rate;
        s.emergencyCutAt = null;
        delete s.protectionSince;
        s.mode = 'probe';
        s.reason = 'emergency-protection-expired';
    }
    if (o.httpErrors || o.missingTimeouts) s.lastErrorAt = o.now;

    if (o.missingTimeouts || s.mode === 'emergency') {
        assert(emergency, 'Emergency timing must be explicitly specified for this experiment');
        assert(emergency.cutIntervalMs > 0 && emergency.stableMs > 0);
        if (s.mode !== 'emergency') {
            s.mode = 'emergency';
            s.emergencyEntries++;
            s.protectionSince = o.now;
            // Delayed distress may arrive after an earlier HTTP-triggered cut.
            // Remember the high-water mark, not the already-reduced emergency rate.
            s.redZone ??= s.peakRate ?? s.rate;
            s.emergencyCeiling = Math.max(floor, s.knownSafeRate || floor);
            s.emergencyCutAt = o.now;
            s.nextAt = o.now + emergency.cutIntervalMs;
            s.persistentErrors = false;
            setRate(s.rate - 10, 'missing-reply-emergency-cut');
            return s;
        }
        // Old request timeouts still count as distress, as specified by the user.
        if (o.missingTimeouts || o.httpErrors) s.persistentErrors = true;
        if (s.persistentErrors && o.now >= s.nextAt) {
            setRate(s.rate - 10, 'continuing-emergency-cut');
            s.emergencyCutAt = o.now;
            s.nextAt = o.now + emergency.cutIntervalMs;
            s.persistentErrors = false;
            return s;
        }
        const quiet = o.now - (s.lastErrorAt ?? o.now) >= emergency.stableMs;
        const evidence = !emergency.requirePostCutReplies || o.postCutReplies > 0;
        if (quiet && evidence) {
            s.mode = 'recover';
            s.nextAt = o.now + 2000;
            s.reason = 'emergency-stabilized';
            expireProtection();
            s.persistentErrors = false;
        }
        return s;
    }

    if (s.mode === 'ramp-hold') {
        if (o.httpErrors) s.persistentErrors = true;
        // The user explicitly cut during the second ten-second hold when
        // another burst arrived, rather than waiting for that hold to finish.
        if ((s.rampBursts >= 2 && o.httpErrors) || (o.now >= s.nextAt && s.persistentErrors)) {
            setRate(s.rate - 2, 'persistent-ramp-errors-step-down');
            s.mode = 'backoff';
            s.nextAt = o.now + 5000;
            s.persistentErrors = false;
        } else if (o.now >= s.nextAt) {
            s.mode = 'ramp';
            s.reason = 'ramp-errors-settled';
        }
        return s;
    }
    if (s.mode === 'hold' || s.mode === 'backoff') {
        if (o.httpErrors) s.persistentErrors = true;
        if (o.now < s.nextAt) return s;
        if (s.persistentErrors) {
            setRate(s.rate - 2, 'persistent-http-errors-step-down');
            s.mode = 'backoff';
            s.nextAt = o.now + 5000;
            s.persistentErrors = false;
        } else {
            s.mode = s.emergencyCeiling === null ? 'probe' : 'recover';
            s.nextAt = o.now + 2000;
            s.reason = 'http-errors-settled';
        }
        return s;
    }
    if (o.httpErrors) {
        if (s.mode === 'ramp') {
            s.rampBursts++;
            s.mode = 'ramp-hold';
            s.nextAt = o.now + (s.rampBursts === 1 ? 5000 : 10000);
        } else {
            s.mode = 'hold';
            s.nextAt = o.now + 5000;
        }
        s.persistentErrors = false;
        s.reason = 'http-errors-hold';
        return s;
    }

    // Expiry only removes the old bounds after recovery. Keep the two-second probe cadence.
    if (s.mode === 'recover') expireProtection();
    const ceiling = Math.min(target, s.emergencyCeiling ?? Infinity);
    if (s.mode === 'ramp') {
        if (ceiling > s.rate) setRate(Math.min(ceiling, s.rate + 2 * elapsed), 'initial-additive-ramp');
    } else if (o.now >= s.nextAt) {
        const proposed = Math.min(ceiling, s.rate + 2);
        if (proposed > s.rate && (s.redZone === null || proposed < s.redZone)) setRate(proposed, 'two-second-probe');
        else s.reason = 'target-or-healthy-boundary';
        s.nextAt = o.now + 2000;
    }
    // Quiet demand alone never reduces allowance. An unused allowance emits no traffic.
    return s;
}
