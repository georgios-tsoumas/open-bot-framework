import { initialModel, learnReplySurface, ReplyObservation } from './adaptive-policy';
const observation = (options: Partial<ReplyObservation> = {}): ReplyObservation => ({
    sent: 10,
    ok: 10,
    failed: 0,
    skipped: 0,
    latencySum: 5000,
    allowanceSum: 100,
    window: 1,
    windowMs: 1000,
    demand: 2,
    ...options
});
it('learns separate delay/failure cells and cuts rate despite faster surviving replies', () => {
    const healthy = learnReplySurface(initialModel(10), observation());
    expect(healthy.rate).toBeGreaterThan(10);
    const failed = learnReplySurface(
        healthy,
        observation({ ok: 5, failed: 5, latencySum: 100, allowanceSum: 110, window: 2 })
    );
    expect(failed.rate).toBeLessThan(healthy.rate * 0.6);
    expect(Object.keys(failed.cells)).toHaveLength(2);
    expect(failed.failures).toBe(5);
});
it('does not increase rate because OBF or demand underfeeds an allowance', () => {
    expect(learnReplySurface(initialModel(100), observation({ allowanceSum: 1000, demand: 0 })).rate).toBe(100);
});
it('retreats for growing actual-reply latency without any HTTP failure', () => {
    const healthy = learnReplySurface(initialModel(10), observation());
    const slower = learnReplySurface(healthy, observation({ latencySum: 15000, allowanceSum: 110 }));
    expect(slower.rate).toBeLessThan(healthy.rate);
    expect(slower.reason).toBe('reply-delay-increased');
});
it('recovers gradually and holds when correlation yields no classified samples', () => {
    const model = initialModel(10);
    const skipped = learnReplySurface(model, observation({ ok: 0, skipped: 10, latencySum: 0 }));
    expect(skipped.rate).toBe(10);
    const fast = learnReplySurface(model, observation({ latencySum: 1000 }));
    expect(fast.rate).toBeLessThanOrEqual(11);
});

it('does not repeatedly punish delayed failures from the same previous sending rate', () => {
    const failure = observation({ ok: 5, failed: 5, latencySum: 500, allowanceSum: 100 });
    const once = learnReplySurface(initialModel(10), failure);
    const twice = learnReplySurface(once, { ...failure, window: 2 });
    expect(twice.rate).toBe(once.rate);
});

it('remembers a failed-rate boundary and probes recovery only after healthy evidence', () => {
    let model = { ...initialModel(8), unsafeRate: 10, baselineMs: 500, previousReplyMs: 500 };
    const sample = observation({ sent: 8, ok: 8, latencySum: 4000, allowanceSum: 64 });
    model = learnReplySurface(model, sample) as typeof model;
    expect(model.rate).toBe(8);
    model = learnReplySurface(model, { ...sample, window: 2 }) as typeof model;
    expect(model.rate).toBe(8);
    model = learnReplySurface(model, { ...sample, window: 3 }) as typeof model;
    expect(model.rate).toBeGreaterThan(8);
    expect(model.rate).toBeLessThanOrEqual(8.8);
});
