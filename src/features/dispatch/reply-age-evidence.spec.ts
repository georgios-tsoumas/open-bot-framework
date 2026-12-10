import { learnReplyProfile, profileMeanMs, replyAgePressure } from './reply-age-evidence';
import { initialRecovery, rememberCapacity } from './reply-recovery-policy';
import { initialModel, ReplyObservation } from './adaptive-policy';

const recovery = () => ({ ...initialRecovery(20, 0, 300000), replyProfile: { bins: { 4: 90, 44: 10 }, samples: 100 } });
const cohort = (extra: Partial<ReplyObservation> = {}): ReplyObservation => ({
    window: 10,
    windowMs: 2000,
    sent: 100,
    ok: 100,
    failed: 0,
    skipped: 0,
    latencySum: 200000,
    allowanceSum: 2000,
    demand: 0,
    latencyBins: { 4: 90, 44: 10 },
    ...extra
});

it('allows the learned minority of legitimate LLM replies while detecting an excess with the same median', () => {
    const r = recovery();
    expect(profileMeanMs(r, 500)).toBe(2000);
    expect(replyAgePressure(r, { 20: 200 }, { 20: 20 })).toBe(false);
    expect(r.expectedSlowPending).toBe(20);
    expect(replyAgePressure(r, { 20: 200 }, { 20: 40 })).toBe(true);
    expect(r.excessSlowPending).toBe(20);
});

it('compares by request age and ignores replies before their learned completion time', () => {
    const r = recovery();
    expect(replyAgePressure(r, { 3: 200 }, { 3: 200 })).toBe(false);
    expect(replyAgePressure(r, { 48: 200 }, { 48: 5 })).toBe(true);
    expect(r.expectedSlowPending).toBe(0);
});

it('does not infer pressure with missing history or fewer than thirty-two learned replies', () => {
    const r = recovery();
    expect(replyAgePressure(r, undefined, { 20: 40 })).toBe(false);
    r.replyProfile.samples = 31;
    expect(replyAgePressure(r, { 20: 200 }, { 20: 40 })).toBe(false);
});

it('trains only complete classified cohorts and does not normalize overload probes as healthy', () => {
    const r = initialRecovery(20, 0, 300000);
    for (const extra of [{ ok: 99 }, { failed: 1 }, { skipped: 1 }]) learnReplyProfile(r, cohort(extra));
    expect(r.replyProfile).toBeUndefined();
    learnReplyProfile(r, cohort());
    const learned = JSON.stringify(r.replyProfile);
    learnReplyProfile(r, cohort({ demand: 1, latencyBins: { 100: 100 } }));
    expect(JSON.stringify(r.replyProfile)).toBe(learned);
    for (let i = 0; i < 30; i++) learnReplyProfile(r, cohort());
    expect(r.replyProfile?.samples).toBe(2048);
});

it('includes late complete cohorts in the timing profile without moving the capacity proof backwards', () => {
    const m = { ...initialModel(20), recovery: initialRecovery(20, 0, 300000) };
    m.recovery.proofWindow = 11;
    const next = rememberCapacity(m, cohort(), 8);
    expect(next.recovery?.replyProfile?.samples).toBe(100);
    expect(next.recovery?.proofWindow).toBe(11);
    expect(next.recovery?.verifiedRate).toBe(0);
});
