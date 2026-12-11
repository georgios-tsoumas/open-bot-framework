import { initialModel, learnReplySurface, ReplyObservation, withMinimumRate } from './adaptive-policy';
import { defaultErrorBoundaryOptions, initialErrorProbe, learnErrorBoundary } from './error-boundary-policy';
import { guardReplyPressure, ReplyPressureObservation } from './reply-pressure-policy';
import { initialRecovery } from './reply-recovery-policy';

const options = { ...defaultErrorBoundaryOptions, capacityTtlMs: 300000 };
const cohort = (window: number, rate: number): ReplyObservation => ({
    window,
    observedWindow: window,
    windowMs: 2000,
    sent: 40,
    ok: 20,
    failed: 20,
    skipped: 0,
    latencySum: 10000,
    allowanceSum: rate * 40,
    demand: 10
});
const signal = (window: number, extra: Partial<ReplyPressureObservation> = {}): ReplyPressureObservation => ({
    window,
    now: window * 2000,
    windowMs: 2000,
    sent: 12,
    ok: 12,
    bins: { 3: 12 },
    currentRps: 2,
    demand: 0,
    waiting: 0,
    pending: 0,
    agedPending: 0,
    ...extra
});

it.each([10, 25])('bounds repeated explicit failures in both policies at the configured floor %s', floor => {
    let errors = initialModel(100, floor),
        latency = initialModel(100, floor);
    for (let window = 1; window <= 30; window++) {
        errors = learnErrorBoundary(errors, cohort(window, errors.rate));
        latency = learnReplySurface(latency, cohort(window, latency.rate));
        expect(errors.rate).toBeGreaterThanOrEqual(floor);
        expect(latency.rate).toBeGreaterThanOrEqual(floor);
    }
    expect(errors.rate).toBe(floor);
    expect(latency.rate).toBe(floor);
});

it('bounds a learned loss surface recommendation below the floor', () => {
    const model = initialModel(20, 10);
    model.cells['5:4'] = {
        observations: 10,
        messages: 400,
        qualifiedMessages: 400,
        recommendedRate: 0.1,
        achievedRate: 0.1,
        failureFraction: 0.5,
        replyMs: 500
    };
    expect(learnErrorBoundary(model, cohort(1, 20)).rate).toBe(10);
});

it('bounds prolonged quiet-traffic revalidation without inventing verified capacity', () => {
    let model = {
        ...initialModel(100, 10),
        errorProbe: initialErrorProbe(),
        recovery: initialRecovery(100, 0, 300000)
    };
    for (let window = 1; window <= 100; window++) {
        model = guardReplyPressure(model, signal(window), options) as typeof model;
        expect(model.rate).toBeGreaterThanOrEqual(10);
    }
    expect(model.rate).toBe(10);
    expect(model.recovery.verifiedRate).toBe(0);
});

it('bounds repeated pending-reply pressure while preserving the drain guard', () => {
    let model = guardReplyPressure(initialModel(100, 10), signal(1), options);
    for (let window = 2; window <= 100; window++) {
        model = guardReplyPressure(
            model,
            signal(window, { waiting: 20, demand: 20, pending: 20, agedPending: 20 }),
            options
        );
        expect(model.rate).toBeGreaterThanOrEqual(10);
    }
    expect(model.rate).toBe(10);
    expect(model.guard?.growthAllowed).toBe(false);
    expect(model.recovery?.drainRequired).toBe(true);
});

it('repairs persisted low allowances without overwriting learned evidence', () => {
    const old = {
        ...initialModel(0.1),
        successes: 123,
        failures: 16,
        recovery: { ...initialRecovery(0.1, 34, 300000), verifiedRate: 0.1 }
    };
    const repaired = withMinimumRate(old, 10);
    expect(repaired.rate).toBe(10);
    expect(repaired.minimumRate).toBe(10);
    expect(repaired.successes).toBe(123);
    expect(repaired.failures).toBe(16);
    expect(repaired.recovery?.verifiedRate).toBe(0.1);
    expect(old.rate).toBe(0.1);
});
