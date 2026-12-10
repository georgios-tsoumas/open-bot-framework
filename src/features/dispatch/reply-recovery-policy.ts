import { AdaptiveModel, RecoveryState, ReplyObservation } from './adaptive-policy';
import type { ErrorBoundaryOptions } from './error-boundary-policy';
import type { ReplyPressureObservation } from './reply-pressure-policy';

export interface RecoveryOptions extends ErrorBoundaryOptions {
    capacityTtlMs: number;
}

export const initialRecovery = (rate: number, generation: number, capacityTtlMs: number): RecoveryState => ({
    capacityTtlMs,
    verifiedRate: 0,
    verifiedAt: 0,
    verifiedReplyMs: 0,
    invalidatedWindow: -1,
    proofWindow: -1,
    candidateRate: 0,
    candidateReplyMs: 0,
    candidateWindows: 0,
    anchorRate: rate,
    generation,
    healthyWindows: 0,
    lastEvidenceOk: 0,
    lastWindow: -1,
    mode: 'hold',
    observedSent: 0,
    observedOk: 0,
    unresolved: 0
});

export function replyMedian(bins: Record<string, number> | undefined, total: number): number {
    if (!bins || !total) return 0;
    let count = 0;
    for (const [bucket, n] of Object.entries(bins).sort((a, b) => Number(a[0]) - Number(b[0]))) {
        count += n;
        if (count >= total / 2) return Number(bucket) * 250;
    }
    return 0;
}

export function freshCapacity(r: RecoveryState | undefined, now: number): number {
    return r && r.verifiedAt > 0 && now - r.verifiedAt <= r.capacityTtlMs ? r.verifiedRate : 0;
}

/** Only complete, classified cohorts can establish capacity. Pending replies
 * never become synthetic successes. Lower quiet traffic cannot refresh a peak. */
export function rememberCapacity(model: AdaptiveModel, o: ReplyObservation, minReplies: number): AdaptiveModel {
    if (!model.recovery) return model;
    const r = { ...model.recovery };
    const next = { ...model, recovery: r };
    if (o.window <= r.invalidatedWindow || o.window <= r.proofWindow) return next;
    const priorWindow = r.proofWindow;
    r.proofWindow = o.window;
    if (o.failed || o.skipped || o.ok !== o.sent || o.ok < minReplies) {
        r.candidateWindows = 0;
        return next;
    }
    const observed = Math.min(o.allowanceSum / o.sent, (o.sent * 1000) / o.windowMs);
    const median = replyMedian(o.latencyBins, o.ok);
    if (
        r.candidateWindows &&
        o.window - priorWindow <= 3 &&
        observed >= r.candidateRate * 0.85 &&
        observed <= r.candidateRate * 1.15
    ) {
        r.candidateWindows++;
        r.candidateRate = Math.min(r.candidateRate, observed);
        r.candidateReplyMs = Math.max(r.candidateReplyMs, median);
    } else {
        r.candidateWindows = 1;
        r.candidateRate = observed;
        r.candidateReplyMs = median;
    }
    const now = (o.observedWindow ?? o.window) * o.windowMs;
    if (r.candidateWindows >= 2 && (!freshCapacity(r, now) || r.candidateRate >= r.verifiedRate * 0.95)) {
        r.verifiedRate = r.candidateRate;
        // Timestamp the work that proved capacity, not its delayed completion.
        r.verifiedAt = o.window * o.windowMs;
        r.verifiedReplyMs = r.candidateReplyMs;
        r.anchorRate = Math.max(r.anchorRate, r.verifiedRate);
    }
    return next;
}

/** Fast observations authorize bounded probes, not completed-delivery accounting.
 * At least 80% of this generation must have replied. The remaining requests stay
 * pending, retain their deadlines, and can still fail/back off the shared model. */
export function recoverReplyRate(
    model: AdaptiveModel,
    o: ReplyPressureObservation,
    options: RecoveryOptions
): AdaptiveModel {
    if (!model.recovery || !model.guard || !model.errorProbe) return model;
    const r = { ...model.recovery },
        p = { ...model.errorProbe };
    const next = { ...model, recovery: r, errorProbe: p };
    r.mode = 'hold';
    if (r.lastWindow >= o.window) return next;
    if (r.generation !== p.generation || o.window > r.lastWindow + 1) {
        r.healthyWindows = 0;
        r.lastEvidenceOk = 0;
    }
    r.lastWindow = o.window;
    r.generation = p.generation;
    const ok = o.generationOk ?? 0,
        sent = o.generationSent ?? 0;
    r.observedSent = sent;
    r.observedOk = ok;
    r.unresolved = Math.max(0, sent - ok - (o.generationFailed || 0) - (o.generationSkipped || 0));
    const eligible =
        model.guard.growthAllowed &&
        sent >= options.minReplies &&
        ok >= sent * 0.8 &&
        !(o.generationFailed || o.generationSkipped) &&
        (o.generationStartedAt ?? 0) > 0 &&
        o.now - o.generationStartedAt! >= Math.max(2 * o.windowMs, 2 * model.guard.medianMs);
    if (!eligible) {
        r.healthyWindows = 0;
        r.lastEvidenceOk = ok;
        return next;
    }
    if (ok - r.lastEvidenceOk < options.minReplies) return next;
    r.lastEvidenceOk = ok;
    if (p.settling > 0) {
        p.settling--;
        r.healthyWindows = 0;
        return next;
    }
    r.healthyWindows++;
    if (r.healthyWindows < Math.max(2, options.healthyWindows)) return next;

    const verified = freshCapacity(r, o.now);
    const epsilon = Math.max(1e-9, model.rate * 1e-9);
    let target: number;
    if (verified > model.rate + epsilon) {
        r.mode = 'recover';
        target = Math.min(verified, model.rate * (1 + Math.min(25, options.growthPercent) / 100));
    } else {
        r.mode = 'explore';
        const nearBoundary = p.boundaryRate && model.rate >= p.boundaryRate * (1 - options.backoffPercent / 100) * 0.95;
        const step = Math.min(10, nearBoundary ? options.boundaryGrowthPercent : options.growthPercent);
        // Several partially observed probes cannot compound without limit. Full
        // successful cohorts must move this anchor before another 25% is exposed.
        target = Math.min(model.rate * (1 + step / 100), Math.max(r.anchorRate, verified) * 1.25);
    }
    r.healthyWindows = 0;
    if (target <= model.rate + epsilon) {
        r.mode = 'hold';
        next.reason = 'awaiting-complete-capacity-evidence';
        return next;
    }
    next.rate = target;
    next.reason = r.mode === 'recover' ? 'recovering-proven-capacity' : 'bounded-reply-probe';
    p.generation++;
    p.changedWindow = o.window;
    p.healthyWindows = 0;
    p.messages = 0;
    p.lastHealthyWindow = undefined;
    return next;
}
