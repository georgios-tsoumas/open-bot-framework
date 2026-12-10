import { AdaptiveModel, initialModel, ReplyObservation } from './adaptive-policy';
import { defaultErrorBoundaryOptions, initialErrorProbe, learnErrorBoundary } from './error-boundary-policy';
import { guardReplyPressure, ReplyPressureObservation } from './reply-pressure-policy';
import { freshCapacity, initialRecovery, rememberCapacity } from './reply-recovery-policy';

const options = { ...defaultErrorBoundaryOptions, capacityTtlMs: 300000 };
const now = (window: number) => window * 2000;
const state = (rate: number, proven = 0): AdaptiveModel => ({
    ...initialModel(rate),
    errorProbe: initialErrorProbe(),
    recovery: { ...initialRecovery(rate, 0, options.capacityTtlMs), verifiedRate: proven, verifiedAt: now(100) }
});
const signal = (
    m: AdaptiveModel,
    window: number,
    extra: Partial<ReplyPressureObservation> = {}
): ReplyPressureObservation => ({
    window,
    now: now(window),
    windowMs: 2000,
    sent: Math.ceil(m.rate * 6),
    ok: 120,
    bins: { 2: 120 },
    currentRps: m.rate,
    demand: 10,
    waiting: 10,
    pending: 10,
    agedPending: 0,
    generationSent: 100 + window * 20,
    generationOk: 90 + window * 20,
    generationStartedAt: now(window) - 10000,
    generationFailed: 0,
    generationSkipped: 0,
    ...extra
});
const cohort = (window: number, rate: number, allowance = rate): ReplyObservation => ({
    latencyBins: { 2: rate * 2 },
    window,
    observedWindow: window + 6,
    windowMs: 2000,
    sent: rate * 2,
    ok: rate * 2,
    failed: 0,
    skipped: 0,
    latencySum: rate * 2 * 500,
    allowanceSum: rate * 2 * allowance,
    demand: 10
});

it('allows recovery to the latency already demonstrated at that rate after quiet traffic', () => {
    let m = state(25, 25);
    m.recovery!.verifiedReplyMs = 1500;
    m = guardReplyPressure(m, signal(m, 101, { sent: 36, currentRps: 6, waiting: 0, demand: 0 }), options);
    m = guardReplyPressure(m, signal(m, 102, { bins: { 6: 120 } }), options);
    m = guardReplyPressure(m, signal(m, 103, { bins: { 6: 120 } }), options);
    expect(m.rate).toBeGreaterThanOrEqual(25);
    expect(m.guard?.retreats).toBe(0);
});

it('still backs off when latency worsens at a constant recently proven rate', () => {
    let m = state(25, 25);
    m.recovery!.verifiedReplyMs = 500;
    m = guardReplyPressure(m, signal(m, 101), options);
    m = guardReplyPressure(m, signal(m, 102, { bins: { 4: 120 } }), options);
    m = guardReplyPressure(m, signal(m, 103, { bins: { 4: 120 } }), options);
    expect(m.rate).toBeLessThan(25);
    expect(m.recovery?.verifiedReplyMs).toBe(0);
    expect(m.failures).toBe(0);
});

it('retains recently proven capacity through a quiet period without refreshing its age', () => {
    let m = state(25, 25);
    for (let w = 101; w <= 120; w++)
        m = guardReplyPressure(m, signal(m, w, { sent: 36, currentRps: 6, waiting: 0, demand: 0 }), options);
    expect(m.rate).toBe(25);
    expect(m.recovery?.verifiedAt).toBe(now(100));
    expect(m.guard?.revalidations).toBe(0);
    expect(m.failures).toBe(0);
});

it('expires confidence instead of treating old demonstrated capacity as permanently safe', () => {
    let m = state(25, 25);
    for (let w = 251; w <= 253; w++)
        m = guardReplyPressure(m, signal(m, w, { sent: 36, currentRps: 6, waiting: 0, demand: 0 }), options);
    expect(freshCapacity(m.recovery, now(253))).toBe(0);
    expect(m.rate).toBeCloseTo(8.1);
    expect(m.recovery?.verifiedRate).toBe(25);
    expect(m.failures).toBe(0);
});

it('recovers in bounded 25 percent steps towards recent fully proven capacity', () => {
    let m = state(10, 25);
    m = guardReplyPressure(m, signal(m, 101), options);
    expect(m.rate).toBe(10);
    m = guardReplyPressure(m, signal(m, 102), options);
    expect(m.rate).toBe(12.5);
    expect(m.recovery?.mode).toBe('recover');
    for (let w = 103; w <= 112; w++) m = guardReplyPressure(m, signal(m, w), options);
    expect(m.rate).toBeGreaterThanOrEqual(25);
    // Above proven capacity, exploration is constrained to its separate budget.
    expect(m.rate).toBeLessThanOrEqual(31.25);
});

it('uses fresh actual replies without declaring pending LLM requests successful', () => {
    let m = state(20);
    m = guardReplyPressure(m, signal(m, 101, { generationSent: 100, generationOk: 85 }), options);
    m = guardReplyPressure(m, signal(m, 102, { generationSent: 120, generationOk: 105 }), options);
    expect(m.rate).toBe(24); // Four extra requests/second for a two-second, eight-request budget.
    expect(m.successes).toBe(0);
    expect(m.failures).toBe(0);
    expect(m.cells).toEqual({});
    expect(m.recovery?.verifiedRate).toBe(0);
});

it('charges pending work from every generation against the exploration budget', () => {
    let m = state(20);
    m.recovery!.replyProfile = { bins: { 4: 90, 44: 10 }, samples: 100 };
    for (let w = 101; w <= 110; w++) m = guardReplyPressure(m, signal(m, w, { latestOk: 20, pending: 50 }), options);
    expect(m.rate).toBe(20);
    expect(m.reason).toBe('probe-exposure-budget-hold');
    expect(m.recovery?.probeExposure).toBe(10);
    expect(m.recovery?.probeBudget).toBe(10);
    expect(m.errorProbe?.generation).toBe(0);
    for (let w = 111; w <= 112; w++) m = guardReplyPressure(m, signal(m, w, { latestOk: 20, pending: 40 }), options);
    expect(m.rate).toBe(25);
    expect(m.recovery?.verifiedRate).toBe(0);
});

it.each([{ generationFailed: 1 }, { generationSkipped: 1 }, { generationStartedAt: now(102) - 1000 }])(
    'holds growth with insufficient or tainted generation evidence: %j',
    extra => {
        let m = state(20);
        for (let w = 101; w <= 102; w++) m = guardReplyPressure(m, signal(m, w, extra), options);
        expect(m.rate).toBe(20);
    }
);

it('does not count the same completed replies as fresh evidence in multiple windows', () => {
    let m = state(20);
    for (let w = 101; w <= 110; w++)
        m = guardReplyPressure(m, signal(m, w, { generationSent: 100, generationOk: 90 }), options);
    expect(m.rate).toBe(20);
});

it('does not promote a configured unused allowance into proven capacity', () => {
    let m = state(78);
    m = rememberCapacity(m, cohort(101, 6, 78), 8);
    m = rememberCapacity(m, cohort(102, 6, 78), 8);
    expect(m.recovery?.verifiedRate).toBe(6);
});

it('quiet completions neither erase nor renew a higher proven rate', () => {
    let m = state(25, 25);
    m = rememberCapacity(m, cohort(101, 6, 25), 8);
    m = rememberCapacity(m, cohort(102, 6, 25), 8);
    expect(m.recovery?.verifiedRate).toBe(25);
    expect(m.recovery?.verifiedAt).toBe(now(100));
});

it('old completed work cannot restore capacity after a pressure reduction', () => {
    let m = state(15, 15);
    m.recovery!.invalidatedWindow = 110;
    m.lastWindow = 115;
    m = learnErrorBoundary(m, cohort(105, 30), options);
    m = learnErrorBoundary(m, cohort(106, 30), options);
    expect(m.recovery?.verifiedRate).toBe(15);
    expect(m.lastWindow).toBe(115);
    expect(m.successes).toBe(120);
    expect(m.rate).toBe(15);
});

it('complete-cohort accounting cannot independently perform a second increase', () => {
    let m = state(20);
    m = guardReplyPressure(m, signal(m, 101), options);
    m = guardReplyPressure(m, signal(m, 102), options);
    expect(m.rate).toBe(24);
    m = learnErrorBoundary(m, cohort(101, 20), options);
    m = learnErrorBoundary(m, cohort(102, 20), options);
    expect(m.rate).toBe(24);
    expect(m.successes).toBe(80);
    expect(m.recovery?.verifiedRate).toBe(20);
});

it('preserves fresh reply evidence across a small generation change without an eighty-percent gate', () => {
    let m = state(20);
    m = guardReplyPressure(m, signal(m, 101, { latestOk: 20, generationSent: 100, generationOk: 50 }), options);
    m.errorProbe!.generation++;
    m = guardReplyPressure(
        m,
        signal(m, 102, {
            latestOk: 20,
            generationSent: 20,
            generationOk: 8,
            generationStartedAt: now(102) - 1000
        }),
        options
    );
    expect(m.rate).toBe(24);
    expect(m.successes).toBe(0);
    expect(m.recovery?.verifiedRate).toBe(0);
    expect(m.recovery?.unresolved).toBe(12);
});

it('does not create new generations for tiny increases near the exposure budget', () => {
    let m = state(20);
    for (let w = 101; w <= 110; w++) m = guardReplyPressure(m, signal(m, w, { latestOk: 20, pending: 17.9 }), options);
    expect(m.rate).toBe(20);
    expect(m.errorProbe?.generation).toBe(0);
});

it('quiet pacing preserves the generation and capacity anchor', () => {
    let m = state(78);
    for (let w = 101; w <= 103; w++)
        m = guardReplyPressure(m, signal(m, w, { sent: 36, currentRps: 6, waiting: 0, demand: 0 }), options);
    expect(m.rate).toBeCloseTo(8.1);
    expect(m.errorProbe?.generation).toBe(0);
    expect(m.recovery?.anchorRate).toBe(78);
    expect(m.recovery?.verifiedRate).toBe(0);
    expect(m.recovery?.pacingMode).toBe('quiet');
});

it('accumulates sparse fresh replies instead of requiring eight completions in every window', () => {
    let m = state(2, 8);
    m = guardReplyPressure(m, signal(m, 101, { latestOk: 4, pending: 2 }), options);
    expect(m.rate).toBe(2);
    m = guardReplyPressure(m, signal(m, 102, { latestOk: 4, pending: 2 }), options);
    expect(m.rate).toBe(2.5);
    expect(m.successes).toBe(0);
});
