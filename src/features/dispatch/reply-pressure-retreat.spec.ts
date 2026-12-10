import { AdaptiveModel, initialModel } from './adaptive-policy';
import { defaultErrorBoundaryOptions, initialErrorProbe } from './error-boundary-policy';
import { measureReplyAge, pressureKeepFraction, trackReplyDrain } from './reply-age-evidence';
import { guardReplyPressure, ReplyPressureObservation } from './reply-pressure-policy';
import { initialRecovery } from './reply-recovery-policy';

const options = { ...defaultErrorBoundaryOptions, capacityTtlMs: 300000 };
const state = (rate = 78): AdaptiveModel => ({
    ...initialModel(rate),
    errorProbe: initialErrorProbe(),
    recovery: { ...initialRecovery(rate, 0, 300000), replyProfile: { bins: { 4: 90, 44: 10 }, samples: 100 } }
});
const observation = (window: number, extra: Partial<ReplyPressureObservation> = {}): ReplyPressureObservation => ({
    window,
    now: window * 1000,
    windowMs: 1000,
    sent: 158,
    ok: 150,
    bins: { 4: 150 },
    currentRps: 52.67,
    demand: 10,
    waiting: 10,
    pending: 60,
    agedPending: 0,
    allAgedPending: 0,
    generationSent: 200,
    generationOk: 140,
    generationFailed: 0,
    generationSkipped: 0,
    generationStartedAt: 1000,
    latestOk: 20,
    sentAges: { 8: 101 },
    pendingAges: { 8: 47 },
    allSentAges: { 8: 101 },
    allPendingAges: { 8: 47 },
    ...extra
});

it('halves actual traffic for the measured severe excess without waiting for delivery failure', () => {
    let m = state();
    m = guardReplyPressure(m, observation(10), options);
    expect(m.rate).toBe(78);
    m = guardReplyPressure(m, observation(11), options);
    expect(m.recovery?.expectedSlowPending).toBeCloseTo(10.1);
    expect(m.recovery?.observedSlowPending).toBe(47);
    expect(m.recovery?.pressureKeepFraction).toBe(0.5);
    expect(m.rate).toBeCloseTo((158 / 3) * 0.5);
    expect(m.recovery?.drainRequired).toBe(true);
    expect(m.failures).toBe(0);
});

it('scales a moderate warning between the existing reduction and the fifty-percent limit', () => {
    const r = state().recovery!;
    const moderate = measureReplyAge(r.replyProfile, { 20: 200 }, { 20: 40 });
    expect(pressureKeepFraction(moderate)).toBeGreaterThan(0.5);
    expect(pressureKeepFraction(moderate)).toBeLessThan(0.9);
    expect(pressureKeepFraction(undefined)).toBe(0.9);
    expect(pressureKeepFraction(measureReplyAge(r.replyProfile, { 20: 200 }, { 20: 20 }))).toBe(0.9);
});

it('allows a fresh post-cut warning to protect the bot while increases are still held', () => {
    let m = guardReplyPressure(state(), observation(10), options);
    m = guardReplyPressure(m, observation(11), options);
    const firstRate = m.rate,
        holdUntil = m.guard!.holdUntil;
    // Admission pauses until 12s. Work dispatched then can be two seconds old
    // at 14s, before the growth hold ends at 17s.
    for (let w = 12; w <= 13; w++)
        m = guardReplyPressure(m, observation(w, { sentAges: {}, pendingAges: {} }), options);
    for (let w = 14; w <= 15; w++)
        m = guardReplyPressure(
            m,
            observation(w, {
                sent: 75,
                currentRps: 25,
                sentAges: { 8: 50 },
                pendingAges: { 8: 30 }
            }),
            options
        );
    expect(15000).toBeLessThan(holdUntil);
    expect(m.rate).toBeLessThan(firstRate);
    expect(m.guard?.retreats).toBe(2);
    expect(m.guard?.growthAllowed).toBe(false);
    expect(m.failures).toBe(0);
});

it('old pressure holds recovery without causing repeated cuts, then permits growth after drain', () => {
    let m = guardReplyPressure(state(), observation(10), options);
    m = guardReplyPressure(m, observation(11), options);
    const rate = m.rate;
    for (let w = 12; w <= 20; w++)
        m = guardReplyPressure(
            m,
            observation(w, {
                sent: 78,
                currentRps: 26,
                sentAges: {},
                pendingAges: {}
            }),
            options
        );
    expect(m.rate).toBe(rate);
    expect(m.guard?.retreats).toBe(1);
    expect(m.guard?.growthAllowed).toBe(false);
    expect(m.recovery?.drainRequired).toBe(true);
    for (let w = 21; w <= 22; w++)
        m = guardReplyPressure(
            m,
            observation(w, {
                sent: 78,
                currentRps: 26,
                pending: 10,
                sentAges: {},
                pendingAges: {},
                allSentAges: { 20: 100 },
                allPendingAges: { 20: 10 }
            }),
            options
        );
    expect(m.recovery?.drainRequired).toBe(false);
    expect(m.guard?.growthAllowed).toBe(true);
    expect(m.guard?.retreats).toBe(1);
    expect(m.failures).toBe(0);
});

it('does not use pre-cut completion medians to compound cuts during the hold', () => {
    let m = guardReplyPressure(state(), observation(10), options);
    m = guardReplyPressure(m, observation(11), options);
    const rate = m.rate;
    for (let w = 12; w <= 16; w++)
        m = guardReplyPressure(
            m,
            observation(w, {
                bins: { 20: 150 },
                sentAges: {},
                pendingAges: {}
            }),
            options
        );
    expect(m.rate).toBe(rate);
    expect(m.guard?.retreats).toBe(1);
});

it('requires fresh non-growing backlog evidence and never interprets missing history as drained', () => {
    const r = state().recovery!;
    r.drainRequired = true;
    for (let i = 0; i < 4; i++) expect(trackReplyDrain(r, undefined, 20, undefined, false, true)).toBe(false);
    expect(trackReplyDrain(r, undefined, 18, 0, false, true)).toBe(false);
    expect(trackReplyDrain(r, undefined, 19, 0, false, true)).toBe(false);
    expect(trackReplyDrain(r, undefined, 17, 0, false, true)).toBe(false);
    expect(trackReplyDrain(r, undefined, 16, 0, false, true)).toBe(true);
});

it('does not carry drain confirmation across skipped windows or growing excess', () => {
    const r = state().recovery!;
    const evidence = (observed: number) => measureReplyAge(r.replyProfile, { 20: 100 }, { 20: observed });
    r.drainRequired = true;
    trackReplyDrain(r, evidence(40), 40, 0, false, true);
    expect(trackReplyDrain(r, evidence(14), 14, 0, false, true)).toBe(false);
    expect(trackReplyDrain(r, evidence(15), 15, 0, false, true)).toBe(false);
    expect(r.drainHealthyWindows).toBe(0);
    expect(trackReplyDrain(r, evidence(13), 13, 0, false, true)).toBe(false);
    expect(trackReplyDrain(r, evidence(12), 12, 0, false, false)).toBe(false);
    expect(trackReplyDrain(r, evidence(11), 11, 0, false, true)).toBe(true);
});
