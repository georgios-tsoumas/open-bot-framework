/** Experimental two-input response surface. The action history is training data,
 * not a third sensor. A cell learns a throughput recommendation from measured
 * reply delay/failure fraction and the rate that produced them. */
export interface SurfaceCell {
    observations: number;
    messages: number;
    recommendedRate: number;
    achievedRate: number;
    failureFraction: number;
    replyMs: number;
    healthyRate?: number;
}
export interface AdaptiveModel {
    rate: number;
    baselineMs: number;
    previousReplyMs: number;
    updates: number;
    successes: number;
    failures: number;
    skipped: number;
    lastWindow: number;
    reason: string;
    cells: Record<string, SurfaceCell>;
    unsafeRate?: number;
    probeCredit?: number;
}
export interface ReplyObservation {
    sent: number;
    ok: number;
    failed: number;
    skipped: number;
    latencySum: number;
    allowanceSum: number;
    window: number;
    windowMs: number;
    demand?: number;
}
export function initialModel(rate: number): AdaptiveModel {
    return {
        rate,
        baselineMs: 0,
        previousReplyMs: 0,
        updates: 0,
        successes: 0,
        failures: 0,
        skipped: 0,
        lastWindow: -1,
        reason: 'initial-probe',
        cells: {}
    };
}
export function learnReplySurface(model: AdaptiveModel, observation: ReplyObservation): AdaptiveModel {
    const next: AdaptiveModel = { ...model, cells: { ...model.cells } };
    const n = observation.ok + observation.failed;
    next.skipped += observation.skipped;
    next.lastWindow = observation.window;
    if (!n) {
        next.reason = 'no-classified-outcomes';
        return next;
    }
    const failure = observation.failed / n;
    const latency = observation.ok ? observation.latencySum / observation.ok : 0;
    const applied = observation.allowanceSum / Math.max(1, observation.sent);
    const achieved = (observation.sent * 1000) / observation.windowMs;
    next.successes += observation.ok;
    next.failures += observation.failed;
    next.updates++;
    // Healthy latency floor adapts down quickly, up slowly. Failed replies never
    // make an empty/fast successful subset look like a healthy speedup.
    if (latency && failure === 0) {
        next.baselineMs = model.baselineMs ? Math.min(model.baselineMs * 1.002, latency) : latency;
    }
    const baseline = next.baselineMs || latency || 1;
    const pressure = latency ? latency / baseline : 1;
    const trend = model.previousReplyMs && latency ? latency / model.previousReplyMs : 1;
    if (latency) next.previousReplyMs = latency;
    // Absolute delay bins preserve per-connection habits; failure bins provide
    // the second surface axis. The table is bounded: 24 delay x 5 failure bins.
    const delayBin = Math.min(23, Math.max(0, Math.floor(Math.log2(Math.max(1, latency || baseline) / 10 + 1))));
    const failureBin = failure === 0 ? 0 : failure <= 0.01 ? 1 : failure <= 0.05 ? 2 : failure <= 0.2 ? 3 : 4;
    const key = `${delayBin}:${failureBin}`;
    const previous = model.cells[key];
    const healthy = failure === 0 && pressure <= 1.3 && trend <= 1.2 && observation.skipped === 0;
    const healthyRate = healthy
        ? Math.max(previous?.healthyRate || 0, Math.min(applied, achieved))
        : previous?.healthyRate || 0;
    let target: number;
    let reason: string;
    if (failure > 0) {
        target = applied * Math.max(0.5, 0.8 * (1 - failure));
        reason = 'failed-replies';
    } else if (pressure > 1.3 || trend > 1.2) {
        target = applied * Math.max(0.5, Math.min(0.9, 1 / Math.max(pressure, trend)));
        reason = 'reply-delay-increased';
    } else if (observation.skipped > 0) {
        target = model.rate;
        reason = 'incomplete-correlation-hold';
    } else if (achieved >= applied * 0.75 && (observation.demand || 0) > 0) {
        target = Math.max(applied * 1.1, healthyRate);
        reason = latency && trend < 0.9 ? 'reply-delay-recovered' : 'healthy-demand-probe';
    } else {
        target = model.rate;
        reason = 'underfed-hold';
    }
    if (failure > 0) {
        next.unsafeRate = Math.min(model.unsafeRate || applied, applied);
        next.probeCredit = 0;
    }
    if (next.unsafeRate) {
        let boundary = next.unsafeRate * 0.8;
        if (healthy && !reason.endsWith('-hold') && applied >= boundary * 0.95) {
            next.probeCredit = (model.probeCredit || 0) + 1;
            if (next.probeCredit >= 3) {
                // A learned boundary is revisable: small, spaced probes detect
                // recovery without re-entering the known failing range every window.
                boundary *= 1.1;
                next.unsafeRate = boundary / 0.8;
                next.probeCredit = 0;
                reason = 'learned-boundary-probe';
            }
        }
        if (target > boundary) {
            target = boundary;
            if (failure === 0) reason = 'learned-loss-boundary';
        }
    }
    const recommendation = previous ? previous.recommendedRate * 0.5 + target * 0.5 : target;
    next.cells[key] = {
        observations: (previous?.observations || 0) + 1,
        messages: (previous?.messages || 0) + n,
        recommendedRate: recommendation,
        achievedRate: previous ? previous.achievedRate * 0.5 + achieved * 0.5 : achieved,
        failureFraction: failure,
        replyMs: latency,
        healthyRate
    };
    // Learned cells influence ordinary recovery/probing. Fresh bad outcomes
    // immediately override an older optimistic cell; increases are bounded.
    const bad = failure > 0 || pressure > 1.3 || trend > 1.2;
    const desired = reason.endsWith('-hold')
        ? model.rate
        : bad
          ? Math.min(model.rate, target)
          : Math.min(target, recommendation);
    next.rate = Math.max(0.1, Math.min(model.rate * 1.1, desired));
    next.reason = reason;
    return next;
}
