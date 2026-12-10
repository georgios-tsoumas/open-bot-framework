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
export function replyAgePressure(
    r: RecoveryState,
    sentAges: Record<string, number> | undefined,
    pendingAges: Record<string, number> | undefined
): boolean {
    const p = r.replyProfile;
    r.expectedSlowPending = r.observedSlowPending = r.excessSlowPending = 0;
    if (!p || p.samples < 32 || !sentAges || !pendingAges) return false;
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
    r.expectedSlowPending = expected;
    r.observedSlowPending = observed;
    r.excessSlowPending = Math.max(0, observed - expected);
    return observed - expected > Math.max(4, expected * 0.35, 3 * Math.sqrt(expected + 1));
}
