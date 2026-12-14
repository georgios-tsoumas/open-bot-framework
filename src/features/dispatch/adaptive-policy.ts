/** Two measured inputs: actual reply delay and failed-reply fraction.
 * Applied rate and probe history attribute feedback to the action that caused it. */
export interface SurfaceCell {
    qualifiedMessages?: number;
    observations: number;
    messages: number;
    recommendedRate: number;
    achievedRate: number;
    failureFraction: number;
    replyMs: number;
    healthyRate?: number;
}
export interface ProbeState {
    changedWindow: number;
    healthyRate: number;
    healthyReplyMs: number;
    healthyGoodput: number;
    recentReplyMs: number[];
    healthyWindows: number;
    messages: number;
    durationMs: number;
    firstHealthyWindow?: number;
    lastHealthyWindow?: number;
    latencySum: number;
    warningRate?: number;
    settling: number;
}
export interface ErrorProbeState {
    generation: number;
    lastLossGeneration: number;
    changedWindow: number;
    healthyWindows: number;
    messages: number;
    lastHealthyWindow?: number;
    settling: number;
    boundaryRate?: number;
    healthyRate?: number;
    healthyReplyMs?: number;
    retreats: number;
    cooldownUntil?: number;
    lossWindow?: number;
    reconciledLossWindow?: number;
}
export interface ReplyGuardState {
    lastWindow: number;
    referenceMs: number;
    referenceRps: number;
    warningWindows: number;
    unusedWindows: number;
    holdUntil: number;
    lastCutAt: number;
    growthAllowed: boolean;
    sentRps: number;
    medianMs: number;
    agedPending: number;
    pending: number;
    retreats: number;
    revalidations: number;
}
export interface AdaptiveModel {
    // At most two adaptive policies per connection. Keep the inactive operator's state across switches.
    alternateOperator?: import('./operator-policy').OperatorState;
    capacitor?: import('./capacitor-policy').CapacitorMemory;
    operator?: import('./operator-policy').OperatorState;
    tuning?: import('./adaptive-tuning').AdaptiveTuning;
    settingsRevision?: number;
    equilibrium?: import('./equilibrium-policy').EquilibriumState;
    /** Configured per-connection admission floor; older policy fixtures may omit it. */
    minimumRate?: number;
    recovery?: RecoveryState;
    guard?: ReplyGuardState;
    errorProbe?: ErrorProbeState;
    operatingRate?: number;
    surfacePrediction?: number;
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
    probe?: ProbeState;
}
export interface RecoveryState {
    drainRequired?: boolean;
    drainHealthyWindows?: number;
    backlogExpectedSlow?: number;
    backlogObservedSlow?: number;
    backlogExcess?: number;
    lastBacklogPending?: number;
    pressureKeepFraction?: number;
    replyProfile?: { bins: Record<string, number>; samples: number };
    expectedSlowPending?: number;
    observedSlowPending?: number;
    excessSlowPending?: number;
    probeBudget?: number;
    probeExposure?: number;
    feedbackHorizonMs?: number;
    freshEvidenceReplies?: number;
    pacingMode?: 'quiet' | 'active';
    capacityTtlMs: number;
    verifiedRate: number;
    verifiedAt: number;
    verifiedReplyMs: number;
    invalidatedWindow: number;
    proofWindow: number;
    candidateRate: number;
    candidateReplyMs: number;
    candidateWindows: number;
    anchorRate: number;
    generation: number;
    healthyWindows: number;
    lastEvidenceOk: number;
    lastWindow: number;
    mode: 'hold' | 'recover' | 'explore';
    observedSent: number;
    observedOk: number;
    unresolved: number;
}
export interface ReplyObservation {
    capacitor?: boolean;
    latencyBins?: Record<string, number>;
    sent: number;
    ok: number;
    failed: number;
    skipped: number;
    latencySum: number;
    allowanceSum: number;
    window: number;
    windowMs: number;
    demand?: number;
    /** Redis current window at decision time, not the old cohort's window. */
    observedWindow?: number;
}
export function withMinimumRate(model: AdaptiveModel, minimumRate: number): AdaptiveModel {
    return { ...model, minimumRate, rate: Math.max(minimumRate, model.rate) };
}

export function initialModel(rate: number, minimumRate = 0.1): AdaptiveModel {
    return {
        rate: Math.max(minimumRate, rate),
        minimumRate,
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
function resetEvidence(p: ProbeState) {
    p.healthyWindows = 0;
    p.messages = 0;
    p.durationMs = 0;
    p.firstHealthyWindow = undefined;
    p.lastHealthyWindow = undefined;
    p.latencySum = 0;
}
export function learnReplySurface(model: AdaptiveModel, observation: ReplyObservation): AdaptiveModel {
    const p: ProbeState = model.probe
        ? { ...model.probe, recentReplyMs: [...model.probe.recentReplyMs] }
        : {
              changedWindow: -1,
              healthyRate: model.rate,
              healthyReplyMs: model.baselineMs,
              healthyGoodput: 0,
              recentReplyMs: [],
              healthyWindows: 0,
              messages: 0,
              durationMs: 0,
              latencySum: 0,
              settling: 0
          };
    const next: AdaptiveModel = { ...model, cells: { ...model.cells }, probe: p };
    next.skipped += observation.skipped;
    next.lastWindow = observation.window;
    const n = observation.ok + observation.failed;
    if (!n) {
        resetEvidence(p);
        next.reason = 'no-classified-outcomes';
        return next;
    }
    const failure = observation.failed / n;
    const latency = observation.ok ? observation.latencySum / observation.ok : 0;
    const applied = observation.allowanceSum / Math.max(1, observation.sent);
    const achieved = (observation.sent * 1000) / observation.windowMs;
    const observedWindow = observation.observedWindow ?? observation.window;
    next.successes += observation.ok;
    next.failures += observation.failed;
    next.updates++;
    if (latency) next.previousReplyMs = latency;
    // Closed cohorts from an earlier allowance still record outcomes. They cannot
    // validate a new probe, including cohorts straddling a rate-change window.
    const current = observation.window > p.changedWindow && Math.abs(applied / model.rate - 1) <= 0.02;
    let target = model.rate;
    let reason = 'awaiting-probe-observations';
    if (failure > 0) {
        next.unsafeRate = Math.min(model.unsafeRate || applied, applied);
        target = Math.min(model.rate, applied * Math.max(0.5, 0.8 * (1 - failure)));
        reason = 'failed-replies';
        if (target < model.rate) {
            p.healthyRate = Math.min(p.healthyRate, target);
            p.healthyGoodput = 0;
            p.settling = 2;
        }
        resetEvidence(p);
    } else if (current && observation.skipped === 0 && observation.ok > 0) {
        // A slow observation never raises the latency reference enough to excuse
        // a continuing climb. Only a small upward drift is allowed per observation.
        next.baselineMs = model.baselineMs ? Math.min(model.baselineMs * 1.002, latency) : latency;
        const previous = p.recentReplyMs.at(-1);
        p.recentReplyMs = [...p.recentReplyMs, latency].slice(-5);
        const h = p.recentReplyMs;
        const reference = h.length >= 4 ? (h[0] + h[1]) / 2 : 0;
        const tail = h.slice(-2);
        const gradual =
            reference > 0 &&
            tail.every(value => value > reference * 1.05) &&
            (tail[0] + tail[1]) / 2 > reference * 1.08;
        const elevated = tail.length === 2 && tail.every(value => value > next.baselineMs * 1.15);
        const rising = !!previous && latency > previous * 1.03 && latency - previous > 2;
        if (p.settling > 0) {
            p.settling--;
            resetEvidence(p);
            reason = 'settling-after-retreat';
        } else if (gradual || elevated) {
            // Return close to the last healthy operating point, not a series of
            // large multiplicative cuts driven by delayed old observations.
            target = Math.min(model.rate * 0.95, p.healthyRate);
            p.warningRate = Math.min(p.warningRate || applied, applied);
            p.healthyRate = target;
            p.healthyGoodput = 0;
            p.settling = 2;
            resetEvidence(p);
            reason = gradual ? 'gradual-reply-delay-retreat' : 'sustained-reply-delay-retreat';
        } else if (rising || latency > next.baselineMs * 1.15) {
            resetEvidence(p);
            reason = 'reply-delay-watch';
        } else if (achieved < applied * 0.75 || !(observation.demand || 0)) {
            resetEvidence(p);
            reason = 'underfed-hold';
        } else {
            // Account for sparse low-rate cohorts, but do not treat a long idle
            // period as part of a new probe or reuse pre-idle confirmation.
            const expectedGap = Math.max(2, Math.ceil(2000 / (model.rate * observation.windowMs)));
            if (p.lastHealthyWindow !== undefined && observation.window - p.lastHealthyWindow > expectedGap)
                resetEvidence(p);
            p.lastHealthyWindow = observation.window;
            p.healthyWindows++;
            p.messages += observation.ok;
            p.firstHealthyWindow ??= observation.window;
            p.durationMs = (observation.window - p.firstHealthyWindow + 1) * observation.windowMs;
            p.latencySum += observation.latencySum;
            const nearDelayBoundary = !!p.warningRate && model.rate >= p.warningRate * 0.9;
            const nearLossBoundary = !!next.unsafeRate && model.rate >= next.unsafeRate * 0.8 * 0.95;
            const requiredWindows = nearLossBoundary ? 6 : nearDelayBoundary ? 4 : 2;
            const goodput = (p.messages * 1000) / p.durationMs;
            const improved =
                model.rate <= p.healthyRate || !p.healthyGoodput || goodput > Math.min(p.healthyGoodput, p.healthyRate);
            if (p.healthyWindows >= requiredWindows && p.messages >= 12 && improved) {
                p.healthyRate = model.rate;
                p.healthyReplyMs = p.latencySum / p.messages;
                p.healthyGoodput = goodput;
                const step = nearDelayBoundary || nearLossBoundary ? 0.02 : 0.05;
                target = model.rate * (1 + step);
                if (next.unsafeRate) {
                    const boundary = next.unsafeRate * 0.8;
                    if (nearLossBoundary) next.unsafeRate = Math.max(next.unsafeRate, target / 0.8);
                    else target = Math.min(target, boundary);
                }
                resetEvidence(p);
                reason = nearDelayBoundary || nearLossBoundary ? 'small-boundary-probe' : 'healthy-throughput-probe';
            } else {
                reason = improved ? 'confirming-healthy-rate' : 'awaiting-throughput-gain';
            }
        }
    } else if (observation.skipped) {
        resetEvidence(p);
        reason = 'incomplete-correlation-hold';
    }
    next.rate = Math.max(model.minimumRate ?? 0.1, target);
    if (next.rate !== model.rate) {
        p.changedWindow = observedWindow;
        // Keep the delay history across upward probes to see a gradual climb.
        // After retreat, start a fresh settling history at the lower rate.
        if (next.rate < model.rate) p.recentReplyMs = [];
    }
    const delayBin = Math.min(23, Math.max(0, Math.floor(Math.log2(Math.max(1, latency || next.baselineMs) / 10 + 1))));
    const failureBin = failure === 0 ? 0 : failure <= 0.01 ? 1 : failure <= 0.05 ? 2 : failure <= 0.2 ? 3 : 4;
    const key = `${delayBin}:${failureBin}`;
    const cell = model.cells[key];
    const qualified = reason === 'healthy-throughput-probe' || reason === 'small-boundary-probe';
    next.cells[key] = {
        observations: (cell?.observations || 0) + 1,
        messages: (cell?.messages || 0) + n,
        recommendedRate: cell ? cell.recommendedRate * 0.5 + next.rate * 0.5 : next.rate,
        achievedRate: cell ? cell.achievedRate * 0.5 + achieved * 0.5 : achieved,
        failureFraction: failure,
        replyMs: latency,
        healthyRate: qualified ? Math.max(cell?.healthyRate || 0, Math.min(applied, achieved)) : cell?.healthyRate || 0
    };
    next.reason = reason;
    return next;
}
