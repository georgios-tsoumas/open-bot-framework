import { operate, operatorEmergency } from './operator-policy';
import type { AdaptiveModel } from './adaptive-policy';

import { tracksReplies, tuningFields } from './adaptive-tuning';

export interface CapacitorSignals {
    now: number;
    demand: number;
    waiting: number;
    http: number;
    missing: number;
    latestReplyStarted: number;
    latestAckStarted?: number;
    acked?: number;
    confirmed: number;
    fuseFailures?: number;
    trip?: string;
    last?: number;
    ack?: boolean;
    reply?: boolean;
}
export interface CapacitorMemory {
    filtered: number;
    guard: Guard | null;
    history: number[];
    ackOnly?: boolean;
    confirmed: number;
    fuseFailures?: number;
    trip?: string;
}
type Reading = {
    now: number;
    demand: number;
    waiting: number;
    httpErrors: number;
    missingTimeouts: number;
    latestReply: number;
    confirmedSafeRate: number;
    replies: number;
};
type Guard = {
    proven: number;
    clean: number;
    first: number;
    target: number;
    limit: number;
    cut: number;
    lastError: number;
    until: number;
    proving: boolean;
    released: boolean;
    stepAt: number;
    strikes: number;
    installedAt: number;
};
const attack = 10;

export function advanceCapacitor(model: AdaptiveModel, signal: CapacitorSignals): boolean {
    const prior = model.operator!;
    const tuning = model.tuning!;
    const tau = tuning.capacitorFilterSeconds ?? tuningFields.capacitorFilterSeconds.default;
    const resistance = tuning.capacitorResistanceSeconds ?? tuningFields.capacitorResistanceSeconds.default;
    const release = -Math.expm1(-1 / (tuning.capacitorReleaseSeconds ?? tuningFields.capacitorReleaseSeconds.default));
    const safeFraction = 1 - (tuning.capacitorHeadroomPercent ?? tuningFields.capacitorHeadroomPercent.default) / 100;
    const floor = model.tuning!.minimumRate,
        protection = model.tuning!.emergencyProtectionMs;
    const memory = model.capacitor;
    const ackOnly = !tracksReplies(tuning);
    const changed = memory && !!memory.ackOnly !== ackOnly;
    const completions = ackOnly ? (signal.acked ?? 0) : signal.confirmed;
    const elapsed = Math.max(1000, signal.now - (prior.lastTickAt ?? signal.now));
    const o: Reading = {
        now: signal.now,
        demand: signal.demand,
        waiting: signal.waiting,
        replies: (Math.max(0, completions - (changed ? completions : (memory?.confirmed ?? 0))) * 1000) / elapsed,
        httpErrors: Math.max(0, signal.http - (prior.seenHttp ?? 0)),
        missingTimeouts: ackOnly ? 0 : Math.max(0, signal.missing - (prior.seenMissing ?? 0)),
        latestReply: ackOnly ? (signal.latestAckStarted ?? 0) : signal.latestReplyStarted,
        confirmedSafeRate: prior.knownSafeRate
    };
    const freshTrip = !!signal.trip && signal.trip !== memory?.trip;
    // The atomic POST outcome can precede the regular terminal marker update.
    if (freshTrip) o.httpErrors = Math.max(1, o.httpErrors);
    const prev = {
        operator: prior,
        history: changed ? [] : (memory?.history ?? []),
        filtered: memory?.filtered ?? prior.rate,
        guard: memory?.guard ?? null
    };
    const now = o.now,
        failure = !!(o.httpErrors || o.missingTimeouts);
    const target = Math.max(o.demand, Math.min(prior.rate, o.waiting / resistance));
    const alpha = -Math.expm1(-1 / tau);
    const history = [...prev.history.slice(-59), o.replies];
    const recent = prev.history.slice(-30);
    const sustained = recent.reduce((a, b) => a + b, 0) / Math.max(1, recent.length);
    const op = operate(
        prior,
        { ...o, waiting: 0, demand: 0, postCutReplies: o.latestReply > (prior.emergencyCutAt ?? now) ? 1 : 0 },
        operatorEmergency,
        floor,
        protection
    );
    const held = failure || ['emergency', 'hold', 'backoff', 'ramp-hold'].includes(prior.mode);
    let g = prev.guard ? { ...prev.guard } : null;
    // A burst of errors from one failed batch counts as one incident.
    // Wait at least a reply deadline before counting another failed recovery.
    const repeated = !!g && g.released && now - g.installedAt >= 30000;
    const trigger = failure && (!g || repeated);
    if (trigger) {
        const support = safeFraction * Math.min(prior.rate, sustained);
        const priorWindow = prev.history.slice(0, -30);
        const earlier = priorWindow.length === 30 ? priorWindow.reduce((a, b) => a + b, 0) / 30 : 0;
        // A missed reply may be 30s old. Require a fully successful send cohort
        // as well as a sustained 30s average before accelerating recovery.
        const reference = recent.length === 30 ? Math.max(sustained, earlier) : 0;
        const backed = safeFraction * Math.min(reference, o.confirmedSafeRate, prior.rate);
        const repeatGuard = repeated && g && g.clean < 120 ? g : null;
        const headroom = Math.max(floor, repeatGuard ? Math.min(support, repeatGuard.target * 0.85) : support);
        const proven = Math.max(floor, repeatGuard ? Math.min(backed, headroom) : backed);
        g = {
            proven,
            clean: 0,
            first: prior.rate,
            target: headroom,
            limit: Math.max(floor, Math.min(headroom, prior.rate - attack)),
            cut: now,
            lastError: now,
            until: now + protection,
            proving: false,
            released: false,
            stepAt: now,
            strikes: repeatGuard ? Math.min(3, repeatGuard.strikes + 1) : 0,
            installedAt: now
        };
    }
    const rebase = !!g && now >= g.until;
    const start = rebase ? prior.rate : prev.filtered;
    const filtered = Math.max(floor, start + alpha * (target - start));
    let stage = 'Tracking';
    if (g) {
        if (failure) {
            g.lastError = now;
            g.clean = 0;
        } else if (o.replies > 0 && o.latestReply > g.cut) {
            g.clean = Math.min(120, g.clean + 1);
            if (g.clean === 120) g.strikes = 0;
        } else if (g.clean < 120) g.clean = 0;
        if (rebase && !g.proving) {
            g.limit = prior.rate;
            g.stepAt = now;
            g.proving = true;
        }
        const cut = op.rate < prior.rate;
        if (trigger || cut) {
            g.limit = Math.min(g.limit, op.rate);
            g.cut = now;
            g.stepAt = now;
            g.until = now + protection;
            g.proving = false;
            stage = trigger ? 'Attack' : 'Further cut';
        } else if (held || now - g.lastError < 10000 || o.latestReply <= g.cut) {
            g.stepAt = now;
            stage = 'Hold';
        } else if (now < g.until) {
            g.limit += release * (g.target - g.limit);
            g.released = true;
            stage = 'Release';
        } else {
            // The old incident ceiling expires. Never unmask the accumulated RC input.
            // Step only after the previous plateau actually produced replies.
            g.released = true;
            stage = 'Proving';
            const reclaim = g.proven > g.limit + 1;
            const interval = (reclaim ? 1000 : 5000) * 2 ** g.strikes;
            const window = history.slice(-10);
            const replyRate = window.reduce((a, b) => a + b, 0) / window.length;
            const proof = now - g.stepAt >= interval && o.latestReply > g.stepAt && replyRate >= g.limit * 0.25;
            if (proof && target > g.limit && prior.rate >= g.limit - 0.5) {
                // Every increase requires fresh evidence from a send after the preceding step.
                g.limit = reclaim ? Math.min(g.proven, g.limit + 6) : g.limit + 1;
                g.stepAt = now;
                stage = reclaim ? 'Reclaim' : 'Step';
            }
        }
    }
    let rate = held ? op.rate : filtered;
    if (!held && rate > prior.rate) {
        rate = Math.max(prior.rate, Math.min(rate, op.emergencyCeiling ?? Infinity));
        if (op.redZone !== null && rate >= op.redZone) rate = prior.rate;
    }
    if (g) rate = Math.min(rate, g.limit);
    rate = Math.max(floor, rate);
    if (rate !== prior.rate && op.rate === prior.rate) op.changes++;
    op.rate = rate;
    op.reason = stage;
    op.peakRate = Math.max(op.peakRate, rate);

    // Compare-and-swap also checks the fuse generation and last fault before clearing.
    const reset = !!(
        signal.trip &&
        !freshTrip &&
        signal.last &&
        now - signal.last >= 10000 &&
        signal.ack &&
        (ackOnly || signal.reply)
    );
    if (signal.trip && !reset) {
        op.rate = floor;
        op.reason = 'Fuse';
        if (g) g.limit = floor;
    }
    op.seenHttp = signal.http;
    op.seenMissing = signal.missing;
    op.demand = signal.demand;
    op.waiting = signal.waiting;
    model.capacitor = {
        filtered,
        guard: g,
        history,
        ackOnly,
        confirmed: completions,
        fuseFailures: signal.fuseFailures ?? 0,
        trip: reset ? undefined : signal.trip
    };
    model.operator = op;
    model.rate = op.rate;
    model.reason = op.reason;
    return reset;
}
