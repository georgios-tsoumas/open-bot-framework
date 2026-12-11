import { surfaceRecommendation } from './reply-surface';
import { AdaptiveModel, ErrorProbeState, ReplyObservation } from './adaptive-policy';
import { rememberCapacity } from './reply-recovery-policy';

export interface ErrorBoundaryOptions {
    growthPercent: number;
    boundaryGrowthPercent: number;
    backoffPercent: number;
    healthyWindows: number;
    minReplies: number;
    settlingWindows: number;
}
export const defaultErrorBoundaryOptions: ErrorBoundaryOptions = {
    growthPercent: 25,
    boundaryGrowthPercent: 5,
    backoffPercent: 30,
    healthyWindows: 1,
    minReplies: 8,
    settlingWindows: 2
};
export const initialErrorProbe = (): ErrorProbeState => ({
    generation: 0,
    lastLossGeneration: -1,
    changedWindow: -1,
    healthyWindows: 0,
    messages: 0,
    settling: 0,
    retreats: 0
});

/** Error-boundary policy: classified failures train the reply surface.
 * When enabled, the shared reply-pressure guard also gates healthy probes.
 * Explicit failures also lower the shared rate immediately in the Redis finish script.
 * Complete cohorts remain authoritative for counts and proven capacity. The
 * optional recovery policy also permits bounded probes from partial observations.
 */
export function learnErrorBoundary(
    model: AdaptiveModel,
    observation: ReplyObservation,
    options: ErrorBoundaryOptions = defaultErrorBoundaryOptions
): AdaptiveModel {
    const probe = { ...(model.errorProbe || initialErrorProbe()) };
    const next: AdaptiveModel = { ...model, cells: { ...model.cells }, errorProbe: probe };
    const reset = () => {
        probe.healthyWindows = 0;
        probe.messages = 0;
        probe.lastHealthyWindow = undefined;
    };
    const n = observation.ok + observation.failed;
    const latency = observation.ok ? observation.latencySum / observation.ok : 0;
    const applied = observation.allowanceSum / Math.max(1, observation.sent);
    const achieved = (observation.sent * 1000) / observation.windowMs;
    const current = observation.window > probe.changedWindow && Math.abs(applied / model.rate - 1) <= 0.02;
    next.lastWindow = Math.max(model.lastWindow, observation.window);
    next.successes += observation.ok;
    next.failures += observation.failed;
    next.skipped += observation.skipped;
    if (n) next.updates++;
    if (latency) {
        next.previousReplyMs = latency;
        next.baselineMs = model.baselineMs ? Math.min(model.baselineMs, latency) : latency;
    }
    const failureFraction = n ? observation.failed / n : 0;
    const prediction = surfaceRecommendation(
        model.cells,
        latency || model.previousReplyMs,
        failureFraction,
        options.minReplies
    );
    next.surfacePrediction = prediction;
    let target = model.rate;
    // Redis Lua cjson rounds floating-point state. A numerical round trip is
    // not new capacity evidence and must not restart a probe generation.
    const rateEpsilon = Math.max(1e-9, model.rate * 1e-9);
    next.reason = 'awaiting-probe-observations';
    if (observation.failed) {
        reset();
        // Fallback for pre-upgrade markers. Normally finish() already reacted and
        // fenced this cohort; its final accounting must not apply a second cut.
        if (current) {
            target = Math.max(
                model.minimumRate ?? 0.1,
                Math.min(model.rate, applied * (1 - options.backoffPercent / 100))
            );
            probe.lastLossGeneration = probe.generation;
            probe.boundaryRate = applied;
            probe.settling = options.settlingWindows;
            probe.retreats++;
        }
        // Reconcile immediate first-error backoff with the learned surface once the
        // actual cohort loss fraction is known. A stale cohort cannot undo recovery.
        const latestLoss = probe.lossWindow === observation.window && probe.reconciledLossWindow !== observation.window;
        // The first error always cuts immediately, but a tiny partial window
        // cannot establish a reliable loss fraction for the learned surface.
        const reliableLoss = n >= options.minReplies;
        if ((current || latestLoss) && reliableLoss && prediction !== undefined) target = Math.min(target, prediction);
        if (latestLoss) probe.reconciledLossWindow = observation.window;
        next.reason =
            prediction !== undefined && reliableLoss && (current || latestLoss)
                ? 'learned-error-backoff'
                : 'failed-replies';
    } else if (!n || observation.skipped) {
        reset();
        next.reason = observation.skipped ? 'incomplete-correlation-hold' : 'no-classified-outcomes';
    } else if (current) {
        if (model.recovery) {
            reset();
            next.reason = 'completed-reply-evidence';
        } else if (model.guard && !model.guard.growthAllowed) {
            reset();
            next.reason = 'reply-pressure-hold';
        } else if (probe.settling > 0) {
            probe.settling--;
            reset();
            next.reason = 'settling-after-error';
        } else if (achieved < applied * 0.75 || !(observation.demand || 0)) {
            reset();
            next.reason = 'underfed-hold';
        } else {
            const gap = Math.max(2, Math.ceil(2000 / (model.rate * observation.windowMs)));
            if (probe.lastHealthyWindow !== undefined && observation.window - probe.lastHealthyWindow > gap) reset();
            probe.lastHealthyWindow = observation.window;
            probe.healthyWindows++;
            probe.messages += observation.ok;
            next.reason = 'confirming-error-free-rate';
            if (
                probe.healthyWindows >= (model.guard ? Math.max(2, options.healthyWindows) : options.healthyWindows) &&
                probe.messages >= options.minReplies
            ) {
                probe.healthyRate = model.rate;
                probe.healthyReplyMs = latency;
                // A former limit is evidence, not a permanent cap: capacity can recover or grow.
                if (probe.boundaryRate && model.rate > probe.boundaryRate * 1.1) probe.boundaryRate = undefined;
                const nearBoundary =
                    !!probe.boundaryRate &&
                    model.rate >= probe.boundaryRate * (1 - options.backoffPercent / 100) * 0.95;
                const configuredStep = nearBoundary ? options.boundaryGrowthPercent : options.growthPercent;
                const step = model.guard ? Math.min(10, configuredStep) : configuredStep;
                const probeCeiling = model.rate * (1 + step / 100);
                // Recover towards known capacity at bounded probe speed; otherwise
                // explore above the currently learned operating point.
                target =
                    prediction !== undefined && prediction > model.rate + rateEpsilon
                        ? Math.min(prediction, probeCeiling)
                        : probeCeiling;
                next.reason = nearBoundary ? 'error-boundary-probe' : 'error-free-throughput-probe';
                reset();
            }
        }
    }
    target = Math.max(model.minimumRate ?? 0.1, target);
    if (Math.abs(target - model.rate) <= rateEpsilon) target = model.rate;
    next.rate = target;
    if (target < model.rate && model.guard) {
        const now = (observation.observedWindow ?? observation.window) * observation.windowMs;
        next.guard = {
            ...model.guard,
            lastCutAt: now,
            holdUntil: now + Math.max(6000, observation.windowMs * 3),
            growthAllowed: false,
            warningWindows: 0,
            unusedWindows: 0
        };
        if (model.recovery)
            next.recovery = {
                ...model.recovery,
                verifiedRate: Math.min(model.recovery.verifiedRate, target),
                verifiedReplyMs: 0,
                anchorRate: Math.min(model.recovery.anchorRate, target),
                invalidatedWindow: observation.observedWindow ?? observation.window,
                healthyWindows: 0,
                candidateWindows: 0,
                lastEvidenceOk: 0,
                mode: 'hold'
            };
    }
    if (target !== model.rate) {
        probe.generation++;
        probe.changedWindow = observation.observedWindow ?? observation.window;
    }
    if (n) {
        const failure = failureFraction;
        const delay = latency || model.previousReplyMs || next.baselineMs;
        const delayBin = Math.min(23, Math.max(0, Math.floor(Math.log2(Math.max(1, delay) / 10 + 1))));
        const failureBin = failure === 0 ? 0 : failure <= 0.01 ? 1 : failure <= 0.05 ? 2 : failure <= 0.2 ? 3 : 4;
        const key = `${delayBin}:${failureBin}`,
            cell = model.cells[key];
        const qualified =
            failure > 0
                ? n >= options.minReplies
                : (model.recovery ? observation.window > model.recovery.invalidatedWindow : current) &&
                  (!model.guard || model.guard.growthAllowed) &&
                  !observation.skipped &&
                  achieved >= applied * 0.75 &&
                  !!observation.demand;
        const oldQualified = cell?.qualifiedMessages || 0;
        const knownRate = oldQualified ? cell.recommendedRate : 0;
        const safeRate = failure ? Math.min(next.rate, applied * (1 - options.backoffPercent / 100)) : applied;
        next.cells[key] = {
            observations: (cell?.observations || 0) + 1,
            messages: (cell?.messages || 0) + n,
            qualifiedMessages: oldQualified + (qualified ? n : 0),
            // Successful probes establish a lower bound on capacity; quiet traffic
            // never erases it. A failure revises the operating recommendation down.
            recommendedRate: qualified
                ? failure
                    ? safeRate
                    : Math.max(knownRate, safeRate)
                : cell?.recommendedRate || 0,
            achievedRate: achieved,
            failureFraction: qualified ? failure : (cell?.failureFraction ?? failure),
            replyMs: qualified ? delay : (cell?.replyMs ?? delay),
            healthyRate: qualified && !failure ? Math.max(cell?.healthyRate || 0, applied) : cell?.healthyRate
        };
        if (!failure || qualified)
            next.operatingRate = surfaceRecommendation(next.cells, delay, failure, options.minReplies);
        if (failure && next.operatingRate !== undefined) next.operatingRate = Math.min(next.operatingRate, next.rate);
    }
    return rememberCapacity(next, observation, options.minReplies);
}
