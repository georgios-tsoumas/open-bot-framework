import { RecoveryState, ReplyObservation } from './adaptive-policy';

/** Complete cohorts train the timing distribution; never treat unresolved work
 * as successful. Demand-bearing probes cannot redefine an established baseline. */
export function learnReplyProfile(r: RecoveryState, o: ReplyObservation): void {
    if (!o.latencyBins || o.failed || o.skipped || o.ok !== o.sent || o.ok < 8) return;
    if ((r.replyProfile?.samples || 0) >= 32 && o.demand) return;
    const bins = { ...r.replyProfile?.bins };
    for (const [bucket, count] of Object.entries(o.latencyBins)) bins[bucket] = (bins[bucket] || 0) + count;
    let samples = Object.values(bins).reduce((a, b) => a + b, 0);
    if (samples > 2048) {
        for (const key of Object.keys(bins)) bins[key] *= 2048 / samples;
        samples = 2048;
    }
    r.replyProfile = { bins, samples };
}

export function profileMeanMs(r: RecoveryState | undefined, fallback: number): number {
    const p = r?.replyProfile;
    return p?.samples
        ? Object.entries(p.bins).reduce((sum, [b, n]) => sum + Number(b) * 250 * n, 0) / p.samples
        : fallback;
}

/** Pending counts at each age are compared with the learned survival function.
 * Histograms are bounded, 250 ms buckets. This signal is not failure accounting. */
export interface ReplyAgeEvidence {
    expected: number;
    observed: number;
    excess: number;
    tolerance: number;
    pressure: boolean;
}

export function measureReplyAge(
    p: RecoveryState['replyProfile'],
    sentAges: Record<string, number> | undefined,
    pendingAges: Record<string, number> | undefined
): ReplyAgeEvidence | undefined {
    if (!p || p.samples < 32 || !sentAges || !pendingAges) return undefined;
    let cumulative = 0,
        median = 0;
    const distribution = Object.entries(p.bins).sort((a, b) => Number(a[0]) - Number(b[0]));
    for (const [bucket, n] of distribution) {
        cumulative += n;
        if (cumulative >= p.samples / 2) {
            median = Number(bucket) * 250;
            break;
        }
    }
    const threshold = Math.max(2000, median * 2);
    let expected = 0,
        observed = 0;
    for (const [ageBin, n] of Object.entries(sentAges)) {
        const age = Number(ageBin) * 250;
        if (age < threshold) continue;
        // Use the youngest possible age in a bucket to avoid false pressure
        // from quantization around ordinary reply-completion boundaries.
        const unfinished = distribution.reduce((sum, [b, count]) => sum + (Number(b) * 250 > age - 250 ? count : 0), 0);
        expected += (n * unfinished) / p.samples;
    }
    for (const [ageBin, n] of Object.entries(pendingAges)) if (Number(ageBin) * 250 >= threshold) observed += n;
    const excess = Math.max(0, observed - expected);
    const tolerance = Math.max(4, expected * 0.35, 3 * Math.sqrt(expected + 1));
    return { expected, observed, excess, tolerance, pressure: excess > tolerance };
}

export function replyAgePressure(
    r: RecoveryState,
    sentAges: Record<string, number> | undefined,
    pendingAges: Record<string, number> | undefined
): boolean {
    const evidence = measureReplyAge(r.replyProfile, sentAges, pendingAges);
    r.expectedSlowPending = evidence?.expected || 0;
    r.observedSlowPending = evidence?.observed || 0;
    r.excessSlowPending = evidence?.excess || 0;
    return evidence?.pressure || false;
}

/** More severe excess calls for a stronger cut of actual traffic. The tolerance
 * absorbs normal sample variation; keep 50-90%, without a fixed requests/s cap. */
export function pressureKeepFraction(evidence: ReplyAgeEvidence | undefined): number {
    if (!evidence?.pressure) return 0.9;
    return Math.max(0.5, Math.min(0.9, (evidence.expected + evidence.tolerance) / evidence.observed));
}

/** Old work can hold recovery, but cannot independently trigger repeated cuts.
 * Require two fresh observations back within tolerance and no rising excess.
 * Without a learned profile, use the existing grace and non-growing pending
 * count; missing observations are not evidence of an empty backlog. */
export function trackReplyDrain(
    r: RecoveryState,
    evidence: ReplyAgeEvidence | undefined,
    pending: number,
    allAgedPending: number | undefined,
    freshPressure: boolean,
    contiguous: boolean
): boolean {
    const previousExcess = r.backlogExcess;
    const previousPending = r.lastBacklogPending;
    r.backlogExpectedSlow = evidence?.expected;
    r.backlogObservedSlow = evidence?.observed;
    r.backlogExcess = evidence?.excess;
    r.lastBacklogPending = pending;
    if (!r.drainRequired) return true;
    if (!contiguous) r.drainHealthyWindows = 0;
    const drained = evidence
        ? !evidence.pressure &&
          (evidence.excess <= 1 || (previousExcess !== undefined && evidence.excess <= previousExcess))
        : pending === 0 || (allAgedPending === 0 && previousPending !== undefined && pending <= previousPending);
    r.drainHealthyWindows = drained && !freshPressure ? (r.drainHealthyWindows || 0) + 1 : 0;
    if (r.drainHealthyWindows >= 2) r.drainRequired = false;
    return !r.drainRequired;
}
