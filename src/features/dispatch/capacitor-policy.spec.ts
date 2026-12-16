import { initialOperator } from './operator-policy';
import { initialModel, AdaptiveModel } from './adaptive-policy';
import { advanceCapacitor, CapacitorSignals } from './capacitor-policy';
import { tuningDefaults } from './adaptive-tuning';
import { countsTowardFuse } from './operator-signals';

it.each([502, 500, 504, 429, 503])('only HTTP 502 counts toward the fuse for %i', status => {
    expect(countsTowardFuse({ isAxiosError: true, response: { status } }, 5000, 5000)).toBe(status === 502);
});
it.each(['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED'])('counts %s but excludes local deadline truncation', code => {
    const error = { isAxiosError: true, code };
    expect(countsTowardFuse(error, 5000, 5000)).toBe(true);
    expect(countsTowardFuse(error, 5, 5000)).toBe(code === 'ECONNRESET');
});
const model = (): AdaptiveModel => ({
    ...initialModel(50, 10),
    operator: initialOperator(50),
    tuning: { ...tuningDefaults(), requiredReplyTypes: ['message'], enabled: true }
});
function sample(m: AdaptiveModel, changes: Partial<CapacitorSignals> = {}) {
    const now = (m.operator!.lastTickAt ?? 0) + 1000;
    return advanceCapacitor(m, {
        now,
        demand: 50,
        waiting: 0,
        http: 0,
        missing: 0,
        latestReplyStarted: now - 50,
        confirmed: (m.capacitor?.confirmed ?? 0) + 50,
        ...changes
    });
}
it('learns headroom before the trip, holds through idle and releases gradually after both forms of evidence', () => {
    const m = model();
    for (let i = 0; i < 40; i++) sample(m);
    const fault = { http: 1, trip: 'A', last: 40500 };
    sample(m, fault);
    expect(m.rate).toBe(10);
    expect(m.capacitor?.guard?.target).toBe(47.5);
    for (let i = 0; i < 16; i++) {
        expect(sample(m, { ...fault, confirmed: 2000, latestReplyStarted: 40000, demand: 0 })).toBe(false);
        expect(m.rate).toBe(10);
    }
    expect(sample(m, { ...fault, ack: true })).toBe(false);
    expect(sample(m, { ...fault, ack: true, reply: true })).toBe(true);
    expect(m.rate).toBeGreaterThan(10);
    expect(m.rate).toBeLessThan(14);
    expect(m.capacitor?.trip).toBeUndefined();
});
it('releases from transport distress with fresh ACKs alone when the list is empty', () => {
    const m = model();
    m.tuning!.requiredReplyTypes = [];
    let acked = 0;
    for (let i = 1; i <= 40; i++)
        sample(m, { acked: (acked += 50), latestAckStarted: i * 1000 - 1, confirmed: 0, latestReplyStarted: 0 });
    const fault = { http: 1, trip: 'B', last: 40500, acked, confirmed: 0, latestReplyStarted: 0, missing: 7 };
    sample(m, fault);
    expect(m.rate).toBe(10);
    expect(m.operator?.mode).not.toBe('emergency');
    for (let i = 0; i < 10; i++) expect(sample(m, fault)).toBe(false);
    expect(sample(m, { ...fault, acked: acked + 1, latestAckStarted: 51500, ack: true })).toBe(true);
    expect(m.rate).toBeGreaterThan(10);
    expect(m.capacitor?.trip).toBeUndefined();
});
it('lets the backlog sustain the previous allowance without adding to demand', () => {
    const m = model();
    sample(m, { demand: 37, waiting: 500 });
    expect(m.rate).toBe(50);
    sample(m, { demand: 37, waiting: 0 });
    expect(m.rate).toBeLessThan(50);
    sample(m, { missing: 1 });
    expect(m.operator?.mode).toBe('emergency');
    expect(m.capacitor?.trip).toBeUndefined();
});
