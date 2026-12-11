import { AdaptiveModel, ReplyGuardState } from './adaptive-policy';
import { initialErrorProbe } from './error-boundary-policy';
import { measureReplyAge, pressureKeepFraction, replyAgePressure, trackReplyDrain } from './reply-age-evidence';
import {
    freshCapacity,
    initialRecovery,
    recoverReplyRate,
    RecoveryOptions,
    replyMedian
} from './reply-recovery-policy';
export interface ReplyPressureObservation {
    latestOk?: number;
    sentAges?: Record<string, number>;
    pendingAges?: Record<string, number>;
    allSentAges?: Record<string, number>;
    allPendingAges?: Record<string, number>;
    allAgedPending?: number;
    window: number;
    now: number;
    windowMs: number;
    sent: number;
    ok: number;
    demand: number;
    bins: Record<string, number>;
    currentRps: number;
    waiting: number;
    pending: number;
    agedPending: number;
    generationSent?: number;
    generationOk?: number;
    generationFailed?: number;
    generationSkipped?: number;
    generationStartedAt?: number;
}
export function guardReplyPressure(
    model: AdaptiveModel,
    o: ReplyPressureObservation,
    options?: RecoveryOptions
): AdaptiveModel {
    if (model.guard && o.window <= model.guard.lastWindow) return model;
    const prior = model.guard;
    const contiguous = prior?.lastWindow === o.window - 1;
    const g: ReplyGuardState = prior
        ? { ...prior }
        : {
              lastWindow: -1,
              referenceMs: 0,
              referenceRps: 0,
              warningWindows: 0,
              unusedWindows: 0,
              holdUntil: 0,
              lastCutAt: 0,
              growthAllowed: false,
              sentRps: 0,
              medianMs: 0,
              agedPending: 0,
              pending: 0,
              retreats: 0,
              revalidations: 0
          };
    // Do not carry consecutive warnings/evidence across an idle gap.
    if (o.window > g.lastWindow + 1) {
        g.warningWindows = 0;
        g.unusedWindows = 0;
    }
    g.lastWindow = o.window;
    g.sentRps = (o.sent * 1000) / (3 * o.windowMs);
    g.pending = o.pending;
    g.agedPending = o.agedPending;
    const median = replyMedian(o.bins, o.ok);
    g.medianMs = median;
    const next: AdaptiveModel = { ...model, guard: g };
    if (options) {
        next.errorProbe = { ...(model.errorProbe || initialErrorProbe()) };
        next.recovery = model.recovery
            ? { ...model.recovery }
            : initialRecovery(model.rate, next.errorProbe.generation, options.capacityTtlMs);
        next.recovery.capacityTtlMs = options.capacityTtlMs;
        next.recovery.mode = 'hold';
    }
    const sufficient = o.ok >= 8 && median > 0;
    if (sufficient && !g.referenceMs) {
        g.referenceMs = median;
        g.referenceRps = g.sentRps;
    }
    const verified = freshCapacity(next.recovery, o.now);
    // Returning to a demonstrated rate may naturally be slower than quiet traffic.
    // Compare against the latency measured at that rate, while that proof is fresh.
    const provenDelay =
        verified && g.sentRps <= verified * 1.1 && o.currentRps <= verified * 1.1 ? next.recovery!.verifiedReplyMs : 0;
    const referenceMs = Math.max(g.referenceMs, provenDelay || 0);
    const broadDelay = sufficient && median >= referenceMs * 1.5 && median - referenceMs >= 250;
    const growingTraffic = g.sentRps > g.referenceRps * 1.15;
    const oldPending = o.agedPending >= 4 && o.agedPending >= o.pending * 0.25;
    // Slow requests are not failures. Age only holds/reduces admission, after a
    // separate grace period; the original reply deadline remains authoritative.
    const excessPending = next.recovery ? replyAgePressure(next.recovery, o.sentAges, o.pendingAges) : false;
    // Rolling completion medians may still describe pre-cut work. During the
    // growth hold, only fresh post-cut pending pressure can justify another cut.
    const pressure =
        (o.now >= g.holdUntil && broadDelay && (growingTraffic || (verified > 0 && g.sentRps >= verified * 0.75))) ||
        oldPending ||
        excessPending;
    const backlog = measureReplyAge(next.recovery?.replyProfile, o.allSentAges, o.allPendingAges);
    const drainReady = next.recovery
        ? trackReplyDrain(next.recovery, backlog, o.pending, o.allAgedPending, pressure, contiguous)
        : true;
    // A bot can slow closed-loop clients before the admission queue fills.
    // Compare with actual recent traffic, not an unused configured allowance.
    const feeding = o.waiting > 0 || (o.sent >= 8 && o.currentRps >= g.sentRps * 0.6);
    g.growthAllowed =
        sufficient &&
        !pressure &&
        drainReady &&
        o.now >= g.holdUntil &&
        g.sentRps >= model.rate * 0.75 &&
        o.currentRps >= model.rate * 0.75 &&
        o.demand > 0;
    g.warningWindows = pressure && feeding ? g.warningWindows + 1 : 0;
    const unused =
        o.sent >= 8 &&
        o.currentRps > 0 &&
        sufficient &&
        !pressure &&
        o.now >= g.holdUntil &&
        o.waiting === 0 &&
        o.demand === 0 &&
        g.sentRps < model.rate * 0.6 &&
        o.currentRps < model.rate * 0.6;
    if (next.recovery) next.recovery.pacingMode = unused ? 'quiet' : 'active';
    g.unusedWindows = unused ? g.unusedWindows + 1 : 0;
    let target = model.rate,
        reason = '';
    if (g.warningWindows >= 2) {
        const keep = pressureKeepFraction(measureReplyAge(next.recovery?.replyProfile, o.sentAges, o.pendingAges));
        if (next.recovery) next.recovery.pressureKeepFraction = keep;
        target = Math.max(model.minimumRate ?? 0.1, Math.min(model.rate * 0.85, g.sentRps * keep));
        reason = excessPending
            ? 'excess-pending-replies-retreat'
            : oldPending
              ? 'reply-age-pressure-retreat'
              : 'broad-reply-delay-retreat';
    } else if (g.unusedWindows >= 3) {
        // Revalidate an UNUSED allowance, not a learned permanent capacity cap.
        target = Math.min(
            model.rate,
            Math.max(model.minimumRate ?? 0.1, g.sentRps * 1.35, freshCapacity(next.recovery, o.now))
        );
        reason = 'revalidating-unused-allowance';
        if (target < model.rate) g.revalidations++;
    }
    if (target < model.rate) {
        const p = { ...(model.errorProbe || initialErrorProbe()) };
        if (g.warningWindows >= 2) {
            g.retreats++;
            p.lastLossGeneration = Math.max(p.lastLossGeneration, p.generation);
            // Drain the prior burst before admitting the new generation, just as
            // explicit failures do. Otherwise old pressure contaminates its evidence.
            p.cooldownUntil = o.now + o.windowMs;
        }
        if (g.warningWindows >= 2) {
            p.generation++;
            p.changedWindow = o.window;
            p.healthyWindows = 0;
            p.messages = 0;
            p.lastHealthyWindow = undefined;
        }
        p.settling = options && g.warningWindows < 2 ? 0 : Math.max(p.settling, 2);
        next.errorProbe = p;
        next.rate = target;
        next.reason = reason;
        g.lastCutAt = o.now;
        g.holdUntil = o.now + (options && g.warningWindows < 2 ? o.windowMs : Math.max(6000, o.windowMs * 3));
        if (next.recovery) {
            const r = next.recovery;
            // Quiet demand changes pacing, not the evidence of previous capacity.
            if (g.warningWindows >= 2) r.anchorRate = Math.min(r.anchorRate, target);
            r.generation = p.generation;
            r.healthyWindows = 0;
            r.freshEvidenceReplies = 0;
            r.lastEvidenceOk = 0;
            r.lastWindow = o.window;
            if (g.warningWindows >= 2) {
                r.drainRequired = true;
                r.drainHealthyWindows = 0;
                r.verifiedRate = Math.min(r.verifiedRate, target);
                r.verifiedReplyMs = 0;
                r.invalidatedWindow = o.window;
                r.candidateWindows = 0;
            }
        }
        g.growthAllowed = false;
        g.warningWindows = 0;
        g.unusedWindows = 0;
        // New evidence at the lower rate must cause another retreat; delayed
        // samples and old pending requests cannot cascade cuts by themselves.
        g.referenceMs = median || g.referenceMs;
        g.referenceRps = target;
        return next;
    } else if (
        sufficient &&
        !pressure &&
        drainReady &&
        o.now >= g.holdUntil &&
        !g.growthAllowed &&
        o.sent >= 8 &&
        o.currentRps > 0
    ) {
        g.referenceMs = g.referenceMs * 0.9 + median * 0.1;
        g.referenceRps = g.referenceRps * 0.9 + g.sentRps * 0.1;
    }
    return options ? recoverReplyRate(next, o, options) : next;
}
