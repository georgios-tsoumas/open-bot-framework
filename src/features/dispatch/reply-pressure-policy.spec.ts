import { initialModel, AdaptiveModel } from './adaptive-policy';
import { guardReplyPressure, ReplyPressureObservation } from './reply-pressure-policy';
import { learnErrorBoundary } from './error-boundary-policy';
const observation = (window: number, extra: Partial<ReplyPressureObservation> = {}): ReplyPressureObservation => ({
    window,
    now: window * 2000,
    windowMs: 2000,
    sent: 120,
    ok: 120,
    demand: 10,
    bins: { 2: 120 },
    currentRps: 20,
    waiting: 10,
    pending: 10,
    agedPending: 0,
    ...extra
});
it('ignores occasional legitimate 10-12 second tails without recording failures', () => {
    let m = guardReplyPressure(initialModel(20), observation(1));
    for (let w = 2; w < 12; w++) m = guardReplyPressure(m, observation(w, { bins: { 2: 108, 40: 4, 44: 4, 48: 4 } }));
    expect(m.rate).toBe(20);
    expect(m.guard?.medianMs).toBe(500);
    expect(m.guard?.growthAllowed).toBe(true);
    expect(m.failures).toBe(0);
});
it('learns a healthy slow baseline rather than treating all LLM responses as failure', () => {
    let m: AdaptiveModel = initialModel(20);
    for (let w = 1; w < 12; w++)
        m = guardReplyPressure(m, observation(w, { bins: { 40: 40, 44: 40, 48: 40 }, pending: 220 }));
    expect(m.rate).toBe(20);
    expect(m.guard?.referenceMs).toBe(11000);
    expect(m.failures).toBe(0);
});
it('holds one broad spike and retreats only after sustained pressure using actual traffic', () => {
    let m = guardReplyPressure(initialModel(78), observation(1));
    m = guardReplyPressure(m, observation(2, { sent: 180, currentRps: 30, bins: { 4: 120 } }));
    expect(m.rate).toBe(78);
    expect(m.guard?.growthAllowed).toBe(false);
    m = guardReplyPressure(m, observation(3, { sent: 180, currentRps: 30, bins: { 4: 120 } }));
    expect(m.rate).toBe(27);
    expect(m.guard?.retreats).toBe(1);
    expect(m.failures).toBe(0);
    expect(guardReplyPressure(m, observation(3))).toBe(m);
    m = guardReplyPressure(m, observation(4, { sent: 180, currentRps: 30, bins: { 4: 120 } }));
    expect(m.rate).toBe(27);
});
it('does not compound isolated latency spikes or warnings separated by idle gaps', () => {
    let m = guardReplyPressure(initialModel(30), observation(1));
    m = guardReplyPressure(m, observation(2, { sent: 180, bins: { 4: 120 } }));
    m = guardReplyPressure(m, observation(4, { sent: 180, bins: { 4: 120 } }));
    expect(m.rate).toBe(30);
    m = guardReplyPressure(m, observation(5));
    expect(m.guard?.warningWindows).toBe(0);
});
it('paces sustained aged pending replies without falsely counting failed deliveries', () => {
    let m = guardReplyPressure(initialModel(20), observation(1));
    for (let w = 2; w <= 3; w++) m = guardReplyPressure(m, observation(w, { pending: 20, agedPending: 6 }));
    expect(m.rate).toBe(17);
    expect(m.reason).toBe('reply-age-pressure-retreat');
    expect(m.errorProbe?.cooldownUntil).toBe(8000);
    expect(m.failures).toBe(0);
});
it('revalidates unused allowance without erasing learned capacity', () => {
    let m = initialModel(78);
    m.operatingRate = 50;
    for (let w = 1; w <= 3; w++)
        m = guardReplyPressure(m, observation(w, { sent: 60, currentRps: 10, demand: 0, waiting: 0 }));
    expect(m.rate).toBe(13.5);
    expect(m.operatingRate).toBe(50);
    expect(m.guard?.revalidations).toBe(1);
});
it('prevents stale success from probing or qualifying capacity after demand falls', () => {
    const m = guardReplyPressure(initialModel(20), observation(1, { currentRps: 2, demand: 0, waiting: 0 }));
    const next = learnErrorBoundary(m, {
        window: 1,
        windowMs: 2000,
        sent: 40,
        ok: 40,
        failed: 0,
        skipped: 0,
        latencySum: 20000,
        allowanceSum: 800,
        demand: 10
    });
    expect(next.rate).toBe(20);
    expect(Object.values(next.cells)[0].qualifiedMessages).toBe(0);
});

it('does not revalidate capacity from late replies after traffic stops', () => {
    let m = guardReplyPressure(initialModel(20), observation(1));
    for (let w = 2; w < 20; w++)
        m = guardReplyPressure(m, observation(w, { sent: 0, currentRps: 0, waiting: 0, demand: 0, bins: { 44: 120 } }));
    expect(m.rate).toBe(20);
    expect(m.guard?.revalidations).toBe(0);
    expect(m.guard?.referenceMs).toBe(500);
    expect(m.guard?.growthAllowed).toBe(false);
});

it('requires two completed healthy cohorts and limits each guarded probe to ten percent', () => {
    let m = guardReplyPressure(initialModel(20), observation(1));
    const sample = (window: number) => ({
        window,
        windowMs: 2000,
        sent: 40,
        ok: 40,
        failed: 0,
        skipped: 0,
        latencySum: 20000,
        allowanceSum: 800,
        demand: 10
    });
    m = learnErrorBoundary(m, sample(2));
    expect(m.rate).toBe(20);
    m = learnErrorBoundary(m, sample(3));
    expect(m.rate).toBe(22);
    m = learnErrorBoundary(m, sample(4));
    expect(m.rate).toBe(22);
});

it('protects a busy bot even when slow replies self-throttle clients below an unused allowance', () => {
    let m = guardReplyPressure(initialModel(78), observation(1, { waiting: 0 }));
    for (let w = 2; w <= 3; w++)
        m = guardReplyPressure(m, observation(w, { sent: 180, currentRps: 22, waiting: 0, bins: { 4: 120 } }));
    expect(m.rate).toBe(27);
    expect(m.guard?.retreats).toBe(1);
});

it('does not mistake Redis rounding of learned capacity for a new tiny probe', () => {
    const rate = 14.324532222829;
    let m = guardReplyPressure(initialModel(rate), observation(1));
    m.cells.known = {
        observations: 10,
        messages: 100,
        qualifiedMessages: 100,
        recommendedRate: 14.32453222283,
        achievedRate: rate,
        failureFraction: 0,
        replyMs: 500,
        healthyRate: 14.32453222283
    };
    for (let w = 2; w <= 3; w++)
        m = learnErrorBoundary(m, {
            window: w,
            windowMs: 2000,
            sent: 29,
            ok: 29,
            failed: 0,
            skipped: 0,
            latencySum: 14500,
            allowanceSum: 29 * rate,
            demand: 10
        });
    expect(m.rate).toBeCloseTo(rate * 1.1, 10);
    expect(m.errorProbe?.generation).toBe(1);
});
