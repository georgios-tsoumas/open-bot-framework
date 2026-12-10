import { AdaptiveModel, ReplyGuardState } from './adaptive-policy';
import { initialErrorProbe } from './error-boundary-policy';
export interface ReplyPressureObservation {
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
}
export function guardReplyPressure(model: AdaptiveModel, o: ReplyPressureObservation): AdaptiveModel {
    if (model.guard && o.window <= model.guard.lastWindow) return model;
    const prior = model.guard;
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
    let count = 0,
        median = 0;
    for (const [bucket, n] of Object.entries(o.bins).sort((a, b) => Number(a[0]) - Number(b[0]))) {
        count += n;
        if (count >= o.ok / 2) {
            median = Number(bucket) * 250;
            break;
        }
    }
    g.medianMs = median;
    const next: AdaptiveModel = { ...model, guard: g };
    const sufficient = o.ok >= 8 && median > 0;
    if (sufficient && !g.referenceMs) {
        g.referenceMs = median;
        g.referenceRps = g.sentRps;
    }
    const broadDelay = sufficient && median >= g.referenceMs * 1.5 && median - g.referenceMs >= 250;
    const growingTraffic = g.sentRps > g.referenceRps * 1.15;
    const oldPending = o.agedPending >= 4 && o.agedPending >= o.pending * 0.25;
    // Slow requests are not failures. Age only holds/reduces admission, after a
    // separate grace period; the original reply deadline remains authoritative.
    const pressure = (broadDelay && growingTraffic) || oldPending;
    // A bot can slow closed-loop clients before the admission queue fills.
    // Compare with actual recent traffic, not an unused configured allowance.
    const feeding = o.waiting > 0 || (o.sent >= 8 && o.currentRps >= g.sentRps * 0.6);
    g.growthAllowed =
        sufficient &&
        !pressure &&
        o.now >= g.holdUntil &&
        g.sentRps >= model.rate * 0.75 &&
        o.currentRps >= model.rate * 0.75 &&
        o.demand > 0;
    if (o.now < g.holdUntil) {
        g.warningWindows = 0;
        return next;
    }
    g.warningWindows = pressure && feeding ? g.warningWindows + 1 : 0;
    const unused =
        o.sent >= 8 &&
        o.currentRps > 0 &&
        sufficient &&
        !pressure &&
        o.waiting === 0 &&
        o.demand === 0 &&
        g.sentRps < model.rate * 0.6 &&
        o.currentRps < model.rate * 0.6;
    g.unusedWindows = unused ? g.unusedWindows + 1 : 0;
    let target = model.rate,
        reason = '';
    if (g.warningWindows >= 2) {
        target = Math.max(0.1, Math.min(model.rate * 0.85, g.sentRps * 0.9));
        reason = oldPending ? 'reply-age-pressure-retreat' : 'broad-reply-delay-retreat';
        g.retreats++;
    } else if (g.unusedWindows >= 3) {
        // Revalidate an UNUSED allowance, not a learned permanent capacity cap.
        target = Math.min(model.rate, Math.max(0.1, g.sentRps * 1.35));
        reason = 'revalidating-unused-allowance';
        if (target < model.rate) g.revalidations++;
    }
    if (target < model.rate) {
        const p = { ...(model.errorProbe || initialErrorProbe()) };
        if (g.warningWindows >= 2) {
            p.lastLossGeneration = Math.max(p.lastLossGeneration, p.generation);
            // Drain the prior burst before admitting the new generation, just as
            // explicit failures do. Otherwise old pressure contaminates its evidence.
            p.cooldownUntil = o.now + o.windowMs;
        }
        p.generation++;
        p.changedWindow = o.window;
        p.healthyWindows = 0;
        p.messages = 0;
        p.lastHealthyWindow = undefined;
        p.settling = Math.max(p.settling, 2);
        next.errorProbe = p;
        next.rate = target;
        next.reason = reason;
        g.lastCutAt = o.now;
        g.holdUntil = o.now + Math.max(6000, o.windowMs * 3);
        g.growthAllowed = false;
        g.warningWindows = 0;
        g.unusedWindows = 0;
        // New evidence at the lower rate must cause another retreat; delayed
        // samples and old pending requests cannot cascade cuts by themselves.
        g.referenceMs = median || g.referenceMs;
        g.referenceRps = target;
    } else if (sufficient && !pressure && !g.growthAllowed && o.sent >= 8 && o.currentRps > 0) {
        g.referenceMs = g.referenceMs * 0.9 + median * 0.1;
        g.referenceRps = g.referenceRps * 0.9 + g.sentRps * 0.1;
    }
    return next;
}
