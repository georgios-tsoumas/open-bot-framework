import { AdaptiveModel, initialModel, learnReplySurface, ReplyObservation } from './adaptive-policy';
const sample = (
    m: AdaptiveModel,
    window: number,
    replyMs = 500,
    options: Partial<ReplyObservation> = {}
): ReplyObservation => {
    const sent = Math.max(3, Math.round(m.rate));
    return {
        sent,
        ok: sent,
        failed: 0,
        skipped: 0,
        latencySum: sent * replyMs,
        allowanceSum: sent * m.rate,
        window,
        windowMs: 1000,
        demand: 2,
        ...options
    };
};
const feed = (m: AdaptiveModel, window: number, replyMs = 500, options: Partial<ReplyObservation> = {}) =>
    learnReplySurface(m, sample(m, window, replyMs, options));
const healthyProbe = () => feed(feed(initialModel(10), 1), 2);

it('confirms healthy replies before one five-percent probe', () => {
    const once = feed(initialModel(10), 1);
    expect(once.rate).toBe(10);
    const twice = feed(once, 2);
    expect(twice.rate).toBe(10.5);
    expect(twice.probe?.healthyRate).toBe(10);
    expect(twice.reason).toBe('healthy-throughput-probe');
});
it('uses actual failed replies even when surviving replies are fast', () => {
    const m = healthyProbe();
    const failed = feed(m, 3, 10, { sent: 10, ok: 5, failed: 5, latencySum: 50, allowanceSum: 105 });
    expect(failed.rate).toBe(5.25);
    expect(failed.failures).toBe(5);
    expect(failed.reason).toBe('failed-replies');
    expect(Object.keys(failed.cells)).toHaveLength(2);
});
it('retreats slightly for a gradual climb before any failures occur', () => {
    let m = healthyProbe();
    m = feed(m, 3, 515);
    expect(m.rate).toBe(10.5);
    m = feed(m, 4, 535);
    expect(m.rate).toBe(10.5);
    m = feed(m, 5, 560);
    expect(m.reason).toBe('gradual-reply-delay-retreat');
    expect(m.rate).toBeGreaterThanOrEqual(9.9);
    expect(m.rate).toBeLessThanOrEqual(10);
    expect(m.failures).toBe(0);
});
it('pauses on a single delay spike without retreating and resumes after recovery', () => {
    let m = healthyProbe();
    m = feed(m, 3, 1500);
    expect(m.rate).toBe(10.5);
    expect(m.reason).toBe('reply-delay-watch');
    m = feed(m, 4, 500);
    expect(m.rate).toBe(10.5);
    m = feed(m, 5, 500);
    expect(m.rate).toBeGreaterThan(10.5);
});
it('backs off after two sustained elevated observations', () => {
    let m = healthyProbe();
    m = feed(m, 3, 750);
    expect(m.rate).toBe(10.5);
    m = feed(m, 4, 750);
    expect(m.rate).toBeLessThan(10.5);
});
it('does not stack increases on delayed cohorts from before the decision time', () => {
    let m = feed(initialModel(10), 1);
    m = feed(m, 2, 500, { observedWindow: 20 });
    expect(m.rate).toBe(10.5);
    for (let window = 3; window <= 20; window++) m = feed(m, window);
    expect(m.rate).toBe(10.5);
    expect(m.reason).toBe('awaiting-probe-observations');
    m = feed(m, 21);
    m = feed(m, 22);
    expect(m.rate).toBeGreaterThan(10.5);
});
it('does not increase if OBF or demand underfeeds an allowance', () => {
    let m = initialModel(100);
    for (let window = 1; window <= 10; window++)
        m = feed(m, window, 500, {
            sent: 10,
            ok: 10,
            allowanceSum: 1000,
            latencySum: 5000,
            demand: 0
        });
    expect(m.rate).toBe(100);
});
it('requires a successful throughput gain before retaining and raising a probe', () => {
    let m = healthyProbe();
    for (let window = 3; window <= 6; window++)
        m = feed(m, window, 500, {
            sent: 10,
            ok: 10,
            allowanceSum: 105,
            latencySum: 5000
        });
    expect(m.rate).toBe(10.5);
    expect(m.probe?.healthyRate).toBe(10);
    expect(m.reason).toBe('awaiting-throughput-gain');
});
it('does not repeatedly punish delayed failures from the same previous allowance', () => {
    const failure = sample(initialModel(10), 1, 100, { ok: 5, failed: 5, latencySum: 500 });
    const once = learnReplySurface(initialModel(10), failure);
    const twice = learnReplySurface(once, { ...failure, window: 2 });
    expect(twice.rate).toBe(once.rate);
});
it('requires more healthy observations and a smaller step at a learned loss boundary', () => {
    let m: AdaptiveModel = { ...initialModel(8), unsafeRate: 10, baselineMs: 500 };
    for (let window = 1; window <= 5; window++) m = feed(m, window);
    expect(m.rate).toBe(8);
    m = feed(m, 6);
    expect(m.rate).toBe(8.16);
    expect(m.reason).toBe('small-boundary-probe');
});
it('excludes missing correlation and sparse samples from upward probing', () => {
    let m = feed(initialModel(10), 1);
    m = feed(m, 2, 500, { ok: 0, skipped: 10, latencySum: 0 });
    expect(m.rate).toBe(10);
    m = feed(m, 3, 500, { sent: 1, ok: 1, latencySum: 500, allowanceSum: 10 });
    expect(m.rate).toBe(10);
});

it('can recover below one request per second using evidence across sparse cohorts', () => {
    let m = initialModel(0.5);
    for (let window = 1; window <= 23; window += 2)
        m = feed(m, window, 500, {
            sent: 1,
            ok: 1,
            allowanceSum: m.rate,
            latencySum: 500
        });
    expect(m.rate).toBe(0.525);
    expect(m.probe?.healthyGoodput).toBeCloseTo(12 / 23);
});

it('accepts a measured gain below one percent rather than holding a healthy probe indefinitely', () => {
    let m = initialModel(10);
    for (let window = 1; window <= 4; window++) {
        const sent = window === 4 ? 101 : 100;
        m = feed(m, window, 500, {
            sent,
            ok: sent,
            allowanceSum: sent * m.rate,
            latencySum: sent * 500,
            windowMs: 10000
        });
    }
    expect(m.rate).toBeGreaterThan(10.5);
    expect(m.probe?.healthyGoodput).toBe(10.05);
});

it('does not mistake short-window counting overshoot for a sustainable throughput target', () => {
    let m = healthyProbe();
    m.probe!.healthyGoodput = 10.4; // Previous 10/s allowance can have a rounded-up short window.
    for (let window = 3; window <= 4; window++) {
        const sent = window === 4 ? 101 : 100;
        m = feed(m, window, 500, {
            sent,
            ok: sent,
            allowanceSum: sent * m.rate,
            latencySum: sent * 500,
            windowMs: 10000
        });
    }
    expect(m.rate).toBeGreaterThan(10.5);
});

it('requires fresh confirmation after an idle gap rather than combining old and new demand', () => {
    let m = feed(initialModel(10), 1);
    m = feed(m, 100);
    expect(m.rate).toBe(10);
    expect(m.probe?.healthyWindows).toBe(1);
    m = feed(m, 101);
    expect(m.rate).toBe(10.5);
});
