import { AdaptiveModel, ReplyObservation } from './adaptive-policy';
import { ReplyPressureObservation } from './reply-pressure-policy';
import { tuningDefaults } from './adaptive-tuning';

const defaults = tuningDefaults();

/** Default adaptive policy.
 * Delay is a bounded correction to capacity, never a repeated multiplicative cut.
 * Only complete cohorts train the delay estimates; missing work is not success. */
export interface EquilibriumState {
    mode: 'normal' | 'outage' | 'recover';
    baselineMs: number;
    recentMs: number;
    lastSampleWindow: number;
    lastHealthyWindow: number;
    lastDecisionAt: number;
    barrierWindow: number;
    healthyRate: number;
    capacityRate: number;
    learnedWindows: number;
    healthySince: number;
    holdUntil: number;
    boundaryRate: number;
    boundaryUntil: number;
    outageHealthyWindows: number;
    /** A growth decision needs a completed cohort admitted after the previous increase.
     * Optional so already persisted experimental models remain readable. */
    lastGrowthWindow?: number;
    /** Distinct pressure windows qualify stronger discovery. Optional for persisted models. */
    demandWindow?: number;
    demandWaiting?: number;
    loadedDemandWindows?: number;
}
export const initialEquilibrium = (rate: number): EquilibriumState => ({
    mode: 'normal',
    baselineMs: 0,
    recentMs: 0,
    lastSampleWindow: -1,
    lastHealthyWindow: -1,
    lastDecisionAt: 0,
    barrierWindow: -1,
    healthyRate: 0,
    capacityRate: rate,
    learnedWindows: 0,
    healthySince: 0,
    holdUntil: 0,
    boundaryRate: 0,
    boundaryUntil: 0,
    outageHealthyWindows: 0,
    lastGrowthWindow: -1
});

/** Upgrade in place: preserve counters/cells and the current allowance. Historical
 * achieved throughput is useful evidence; configured allowance and past maxima
 * are not an average. Fresh completions are still required before any growth. */
export function upgradeEquilibrium(model: AdaptiveModel): AdaptiveModel {
    if (model.equilibrium) return model;
    const cells = Object.values(model.cells || {}).filter(
        c =>
            c.failureFraction === 0 &&
            c.achievedRate > 0 &&
            (c.qualifiedMessages || 0) >= 8 &&
            c.achievedRate >= (c.healthyRate || 0) * 0.75
    );
    const weight = cells.reduce((n, c) => n + c.qualifiedMessages!, 0);
    const healthyRate = weight
        ? cells.reduce((n, c) => n + c.achievedRate * c.qualifiedMessages!, 0) / weight
        : model.recovery?.verifiedAt
          ? model.recovery.verifiedRate
          : 0;
    const state = initialEquilibrium(model.rate);
    state.healthyRate = healthyRate;
    state.baselineMs = Math.max(0, model.baselineMs || 0);
    state.recentMs = state.baselineMs;
    state.lastSampleWindow = model.lastWindow ?? -1;
    state.lastHealthyWindow = model.lastWindow ?? -1;
    state.learnedWindows = healthyRate ? 4 : 0;
    state.mode = healthyRate > model.rate ? 'recover' : 'normal';
    return { ...model, equilibrium: state, reason: 'equilibrium-upgraded' };
}

export function learnEquilibrium(model: AdaptiveModel, o: ReplyObservation): AdaptiveModel {
    if (!model.equilibrium) return model;
    const t = model.tuning ?? defaults;
    const s = { ...model.equilibrium };
    const m = { ...model, equilibrium: s, cells: { ...model.cells } };
    m.successes += o.ok;
    m.failures += o.failed;
    m.skipped += o.skipped;
    m.updates++;
    m.lastWindow = Math.max(m.lastWindow, o.window);
    const now = (o.observedWindow ?? o.window) * o.windowMs;
    const classified = o.ok + o.failed;
    const failure = o.failed / Math.max(1, classified);
    const applied = o.allowanceSum / Math.max(1, o.sent);
    // A previous partial-loss cut fences repeated cuts, not stronger outage evidence.
    // Fresh recovery advances lastHealthyWindow so late pre-recovery losses stay fenced.
    if (
        s.mode !== 'outage' &&
        classified >= t.minReplies &&
        failure >= t.outageFailurePercent / 100 &&
        o.window > s.lastHealthyWindow
    ) {
        s.barrierWindow = o.observedWindow ?? o.window;
        s.mode = 'outage';
        s.outageHealthyWindows = 0;
        m.rate = m.minimumRate ?? 10;
        s.capacityRate = m.rate;
        s.healthySince = 0;
        m.reason = 'equilibrium-outage-fail-fast';
        return m;
    }
    if (o.window <= s.barrierWindow) return m;
    if (s.mode === 'outage') {
        // Only fresh completed cohorts can authorize recovery, not old successes or ACKs.
        if (o.failed || o.skipped || o.ok !== o.sent || o.ok < t.minReplies) s.outageHealthyWindows = 0;
        else if (o.window > s.lastSampleWindow) {
            s.lastSampleWindow = o.window;
            s.outageHealthyWindows++;
        }
        if (s.outageHealthyWindows < t.outageHealthyWindows) return m;
        s.mode = 'recover';
        s.healthySince = now;
        s.holdUntil = now;
        s.boundaryUntil = 0;
        s.lastDecisionAt = now;
        s.barrierWindow = o.window;
        s.lastHealthyWindow = o.window;
        m.reason = 'equilibrium-outage-recovered';
        return m;
    }
    if (o.failed > 0) {
        s.healthySince = 0;
        if (now >= s.holdUntil && o.window > s.barrierWindow) {
            const fallback = s.healthyRate
                ? (s.healthyRate * t.fallbackPercent) / 100
                : m.rate * (1 - t.backoffPercent / 100);
            m.rate = Math.max(m.minimumRate ?? 10, Math.min(m.rate * (1 - t.backoffPercent / 100), fallback));
            s.capacityRate = m.rate;
            s.mode = 'recover';
            s.boundaryRate = Math.min(s.boundaryRate || applied, applied);
            s.boundaryUntil = now + t.boundaryRetentionMs;
            s.holdUntil = now + Math.max(t.holdMinimumMs, s.baselineMs * t.holdLatencyMultiplier);
            s.barrierWindow = o.observedWindow ?? o.window;
            m.reason = 'equilibrium-error-fallback';
        }
        return m;
    }
    if (o.skipped || o.ok !== o.sent || o.ok < t.minReplies || o.window <= s.lastSampleWindow) return m;
    const mean = o.latencySum / o.ok;
    const elapsed = s.lastSampleWindow < 0 ? o.windowMs : Math.min(10000, (o.window - s.lastSampleWindow) * o.windowMs);
    s.lastSampleWindow = o.window;
    s.lastHealthyWindow = o.window;
    const smooth = (previous: number, halfLife: number) =>
        previous ? previous + (mean - previous) * (1 - 2 ** (-elapsed / halfLife)) : mean;
    s.baselineMs = smooth(s.baselineMs, t.baselineHalfLifeMs);
    s.recentMs = smooth(s.recentMs, t.recentHalfLifeMs);
    s.learnedWindows++;
    s.healthySince ||= now;
    m.baselineMs = s.baselineMs;
    m.previousReplyMs = mean;
    const demonstrated = Math.min(applied, (o.sent * 1000) / o.windowMs);
    // Keep recovery samples out of the reference until completed work proves that
    // the restored allowance is actually sustainable. Setting the allowance alone
    // must not turn floor-limited traffic into a new, lower "healthy average".
    const restored =
        s.healthyRate > 0 &&
        m.rate >= (s.healthyRate * t.restoredRatePercent) / 100 &&
        applied >= (s.healthyRate * t.restoredAppliedPercent) / 100 &&
        demonstrated >= (s.healthyRate * t.restoredThroughputPercent) / 100 &&
        o.window > (s.lastGrowthWindow ?? -1);
    if (s.mode === 'recover' && s.boundaryUntil <= now && restored) s.mode = 'normal';
    // Average demonstrated healthy throughput, not the historical maximum.
    // A fully healthy 15/s is evidence even with an unused 24/s allowance. Learn
    // normal variation around that reference, but ignore quiet demand far below
    // it unless admission pressure demonstrates that the lower rate is limiting.
    const activeSample =
        !s.healthyRate ||
        demonstrated >= (s.healthyRate * t.activeSamplePercent) / 100 ||
        (!!o.demand && demonstrated >= (applied * t.activeSamplePercent) / 100);
    if (s.learnedWindows >= t.learningWindows && s.mode === 'normal' && activeSample) {
        const weight = 1 - 2 ** (-elapsed / t.averageHalfLifeMs);
        s.healthyRate = s.healthyRate ? s.healthyRate + weight * (demonstrated - s.healthyRate) : demonstrated;
    }
    m.reason = 'equilibrium-healthy-evidence';
    return m;
}

export function paceEquilibrium(model: AdaptiveModel, o: ReplyPressureObservation): AdaptiveModel {
    if (!model.equilibrium || model.equilibrium.mode === 'outage' || model.tuning?.enabled === false) return model;
    const t = model.tuning ?? defaults;
    const s = { ...model.equilibrium };
    const m = { ...model, equilibrium: s };
    const sentRps = (o.sent * 1000) / (3 * o.windowMs);
    if (o.window > (s.demandWindow ?? -1)) {
        const contiguous = s.demandWindow === o.window - 1;
        const utilized = sentRps >= (model.rate * t.demandUtilizationPercent) / 100;
        const sustained = contiguous && o.waiting >= (s.demandWaiting ?? 0);
        s.loadedDemandWindows = utilized && o.waiting > 0 ? (sustained ? (s.loadedDemandWindows ?? 0) + 1 : 1) : 0;
        s.demandWindow = o.window;
        s.demandWaiting = o.waiting;
    }
    const restoring = s.mode === 'recover';
    const interval = restoring
        ? Math.max(o.windowMs * t.recoveryMinimumWindows, Math.min(t.recoveryIntervalCapMs, s.baselineMs))
        : Math.max(t.discoveryMinimumMs, s.baselineMs * t.discoveryLatencyMultiplier);
    if (o.now < s.holdUntil || o.now - s.lastDecisionAt < interval || !s.healthySince || o.ok < t.minReplies) return m;
    // Never use ACKs, pending ages, or an unused configured allowance as proof.
    if (!o.waiting && !o.demand) return m;
    // Rolling successes (or fast ACKs) from before the last increase cannot keep
    // authorizing new increases while the newly admitted work silently fails.
    if (s.lastSampleWindow <= (s.lastGrowthWindow ?? -1)) return m;
    s.lastDecisionAt = o.now;
    // waiting is the actual admission backlog. demand counts denied acquisition
    // attempts, not unique arrivals, so only use it as a boolean above. Normalize
    // backlog by two seconds of completed throughput to size the next step.
    const completedRps = (o.ok * 1000) / (3 * o.windowMs);
    const pressure = Math.min(1, o.waiting / Math.max(1, completedRps * t.pressureSeconds));
    // Stronger discovery needs sustained, non-shrinking admission backlog AND
    // >=85% actual utilization for two distinct windows. Retry polls alone do
    // not qualify. Recovery, latency gates, holds and failure memory are unchanged.
    const discoveryCeiling =
        ((s.loadedDemandWindows ?? 0) >= t.demandWindows ? t.discoveryBoostPercent : t.discoveryMaximumPercent) / 100;
    const step = restoring
        ? (t.recoveryMinimumPercent + (t.recoveryMaximumPercent - t.recoveryMinimumPercent) * pressure) / 100
        : t.discoveryMinimumPercent / 100 + (discoveryCeiling - t.discoveryMinimumPercent / 100) * pressure;
    let targetCapacity = s.capacityRate;
    const reference = Math.max(m.minimumRate ?? 10, s.healthyRate);
    const ceiling =
        s.boundaryUntil > o.now
            ? Math.min(reference, Math.max(m.minimumRate ?? 10, (s.boundaryRate * t.fallbackPercent) / 100))
            : reference;
    if (restoring) {
        if (ceiling > targetCapacity) targetCapacity = Math.min(ceiling, targetCapacity * (1 + step));
        // With no reference, fresh successful work permits ordinary discovery.
        if (!s.healthyRate && s.boundaryUntil <= o.now) s.mode = 'normal';
    } else if (s.recentMs <= s.baselineMs * (1 + t.latencyTolerancePercent / 100)) {
        targetCapacity *= 1 + step;
    }
    s.capacityRate = targetCapacity;
    const ratio = s.baselineMs > 0 && s.recentMs > 0 ? s.baselineMs / s.recentMs : 1;
    const correction = Math.max(
        t.correctionMinimumPercent / 100,
        Math.min(t.correctionMaximumPercent / 100, ratio ** t.latencyExponent)
    );
    const target = Math.max(m.minimumRate ?? 10, Math.min(restoring ? ceiling : Infinity, targetCapacity * correction));
    // Normal delay corrections cannot move more than 2% in one horizon.
    m.rate = Math.max(m.rate * (1 - t.delayReductionPercent / 100), Math.min(m.rate * (1 + step), target));
    m.rate = Math.max(m.minimumRate ?? 10, m.rate);
    if (m.rate > model.rate) s.lastGrowthWindow = o.window;
    m.reason = restoring ? 'equilibrium-demand-recovery' : 'equilibrium-microadjustment';
    return m;
}
