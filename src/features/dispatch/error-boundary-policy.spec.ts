import { initialModel, AdaptiveModel, ReplyObservation } from './adaptive-policy';
import { defaultErrorBoundaryOptions, learnErrorBoundary, initialErrorProbe } from './error-boundary-policy';
const sample = (
    m: AdaptiveModel,
    window: number,
    replyMs = 500,
    extra: Partial<ReplyObservation> = {}
): ReplyObservation => {
    const sent = Math.ceil(m.rate * 2);
    return {
        sent,
        ok: sent,
        failed: 0,
        skipped: 0,
        latencySum: sent * replyMs,
        allowanceSum: sent * m.rate,
        window,
        windowMs: 2000,
        demand: 10,
        ...extra
    };
};
it('grows 25 percent on healthy demand despite latency variation that stopped the old policy', () => {
    let m = initialModel(8);
    for (const [i, delay] of [480, 530, 490, 540, 560].entries()) m = learnErrorBoundary(m, sample(m, i + 1, delay));
    expect(m.rate).toBeCloseTo(8 * 1.25 ** 5);
    expect(m.failures).toBe(0);
});
it('cuts on the first failure even when successful replies stay fast', () => {
    const m = initialModel(20);
    const next = learnErrorBoundary(m, sample(m, 1, 10, { failed: 1, ok: 39, latencySum: 390 }));
    expect(next.rate).toBe(14);
    expect(next.errorProbe?.retreats).toBe(1);
});
it('accounts for a cohort already cut by immediate feedback without cutting twice', () => {
    const m = {
        ...initialModel(14),
        errorProbe: {
            ...initialErrorProbe(),
            generation: 1,
            lastLossGeneration: 0,
            changedWindow: 2,
            settling: 2,
            retreats: 1,
            boundaryRate: 20
        }
    };
    const next = learnErrorBoundary(m, sample(initialModel(20), 1, 10, { failed: 1, ok: 39, latencySum: 390 }));
    expect(next.rate).toBe(14);
    expect(next.failures).toBe(1);
    expect(next.errorProbe?.retreats).toBe(1);
});
it('settles after a failure, then uses smaller probes around the learned limit', () => {
    let m = learnErrorBoundary(initialModel(20), sample(initialModel(20), 1, 500, { failed: 1, ok: 39 }));
    m = learnErrorBoundary(m, sample(m, 2));
    m = learnErrorBoundary(m, sample(m, 3));
    expect(m.rate).toBe(14);
    m = learnErrorBoundary(m, sample(m, 4));
    expect(m.rate).toBeCloseTo(14.7);
    expect(m.reason).toBe('error-boundary-probe');
});
it('can discover increased capacity beyond a historical failure rate', () => {
    let m: AdaptiveModel = { ...initialModel(14), errorProbe: { ...initialErrorProbe(), boundaryRate: 20 } };
    for (let window = 1; window <= 15; window++) m = learnErrorBoundary(m, sample(m, window));
    expect(m.rate).toBeGreaterThan(30);
    expect(m.errorProbe?.boundaryRate).toBeUndefined();
});
it('does not increase on underfed, ambiguous, sparse or old observations', () => {
    const m = initialModel(8);
    expect(learnErrorBoundary(m, sample(m, 1, 500, { demand: 0 })).rate).toBe(8);
    expect(learnErrorBoundary(m, sample(m, 1, 500, { skipped: 1 })).rate).toBe(8);
    expect(learnErrorBoundary(m, sample(m, 1, 500, { sent: 1, ok: 1, allowanceSum: 8 })).rate).toBe(8);
    let next = learnErrorBoundary(m, sample(m, 1, 500, { observedWindow: 20 }));
    for (let window = 2; window <= 20; window++) next = learnErrorBoundary(next, sample(next, window));
    expect(next.rate).toBe(10);
});
it('applies configurable growth and evidence requirements', () => {
    const options = { ...defaultErrorBoundaryOptions, growthPercent: 40, healthyWindows: 2 };
    let m = learnErrorBoundary(initialModel(8), sample(initialModel(8), 1), options);
    expect(m.rate).toBe(8);
    m = learnErrorBoundary(m, sample(m, 2), options);
    expect(m.rate).toBeCloseTo(11.2);
});

it('uses the learned delay/loss surface to choose a stricter operating rate after failure', () => {
    const m = initialModel(20);
    m.cells['learned'] = {
        observations: 10,
        messages: 100,
        qualifiedMessages: 100,
        recommendedRate: 7,
        achievedRate: 10,
        failureFraction: 0.25,
        replyMs: 500
    };
    const next = learnErrorBoundary(m, sample(m, 1, 500, { sent: 40, ok: 30, failed: 10, latencySum: 15000 }));
    expect(next.rate).toBeCloseTo(7);
    expect(next.operatingRate).toBeCloseTo(7);
    expect(next.surfacePrediction).toBeCloseTo(7);
    expect(next.reason).toBe('learned-error-backoff');
});
it('keeps the learned operating point separate from the discovery probe', () => {
    const m = learnErrorBoundary(initialModel(8), sample(initialModel(8), 1));
    expect(m.operatingRate).toBe(8);
    expect(m.rate).toBe(10);
    const next = learnErrorBoundary(m, sample(m, 2));
    expect(next.operatingRate).toBe(10);
    expect(next.rate).toBe(12.5);
});

it('does not turn a single failed observation into a confident 100 percent loss prediction', () => {
    const m = initialModel(20);
    m.cells['known-loss'] = {
        observations: 10,
        messages: 100,
        qualifiedMessages: 100,
        recommendedRate: 14,
        achievedRate: 18,
        failureFraction: 0.03,
        replyMs: 500
    };
    m.previousReplyMs = 500;
    m.operatingRate = 20;
    const next = learnErrorBoundary(
        m,
        sample(m, 1, 0, {
            sent: 1,
            ok: 0,
            failed: 1,
            latencySum: 0,
            allowanceSum: 20
        })
    );
    expect(next.rate).toBe(14);
    expect(next.operatingRate).toBe(14);
    expect(next.reason).toBe('failed-replies');
    expect(next.failures).toBe(1);
    expect(next.cells['5:4'].qualifiedMessages).toBe(0);
});

it('does not create another retreat generation for a round-off-only learned reduction', () => {
    const rate = 14.32453222283;
    const m: AdaptiveModel = {
        ...initialModel(rate),
        errorProbe: { ...initialErrorProbe(), generation: 1, changedWindow: 2, lossWindow: 1 }
    };
    m.cells.known = {
        observations: 10,
        messages: 100,
        qualifiedMessages: 100,
        recommendedRate: 14.324532222829,
        achievedRate: 20,
        failureFraction: 0.025,
        replyMs: 500
    };
    const next = learnErrorBoundary(
        m,
        sample(m, 1, 500, { sent: 40, ok: 39, failed: 1, latencySum: 19500, allowanceSum: 800, observedWindow: 3 })
    );
    expect(next.rate).toBe(rate);
    expect(next.errorProbe?.generation).toBe(1);
    expect(next.failures).toBe(1);
});
