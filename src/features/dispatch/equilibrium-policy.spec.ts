import { initialModel, AdaptiveModel, ReplyObservation } from './adaptive-policy';
import { initialEquilibrium, learnEquilibrium, paceEquilibrium } from './equilibrium-policy';
import { isQueueBudgetTimeout } from './queue-budget-timeout';
import { AxiosError, AxiosResponse } from 'axios';

const model = (): AdaptiveModel => ({ ...initialModel(30, 10), equilibrium: initialEquilibrium(30) });
const cohort = (window: number, ms = 8000, rate = 30, failed = 0): ReplyObservation => ({
    window,
    observedWindow: window + 10,
    windowMs: 2000,
    sent: rate * 2,
    ok: rate * 2 - failed,
    failed,
    skipped: 0,
    latencySum: ms * (rate * 2 - failed),
    allowanceSum: rate * rate * 2,
    demand: 100
});
const pace = (m: AdaptiveModel, now: number) =>
    paceEquilibrium(m, {
        window: Math.floor(now / 2000),
        now,
        windowMs: 2000,
        sent: m.rate * 6,
        ok: 60,
        demand: 100,
        bins: {},
        currentRps: m.rate,
        waiting: 100,
        pending: m.rate * 8,
        agedPending: 0
    });
describe('experimental learned equilibrium', () => {
    it('allows 40% discovery after sustained utilized backlog in distinct windows', () => {
        let m = model();
        Object.assign(m.equilibrium!, {
            baselineMs: 8000,
            recentMs: 8000,
            healthySince: 1000,
            lastSampleWindow: 20,
            lastDecisionAt: 85000
        });
        m = pace(m, 100000);
        expect(m.rate).toBe(30);
        expect(m.equilibrium!.loadedDemandWindows).toBe(1);
        m = pace(m, 100500);
        expect(m.equilibrium!.loadedDemandWindows).toBe(1);
        m = pace(m, 102000);
        expect(m.rate).toBeCloseTo(42);
        expect(pace(m, 200000).rate).toBeCloseTo(42);
    });
    it.each(['underused', 'shrinking', 'quiet', 'gap'])('does not boost discovery with %s demand', kind => {
        let m = model();
        Object.assign(m.equilibrium!, {
            baselineMs: 8000,
            recentMs: 8000,
            healthySince: 1000,
            lastSampleWindow: 20,
            lastDecisionAt: 85000
        });
        m = pace(m, 100000);
        const o = {
            ...pressure(kind === 'gap' ? 104000 : 102000, kind === 'quiet' ? 0 : kind === 'shrinking' ? 99 : 100),
            sent: kind === 'underused' ? 60 : 180
        };
        const next = paceEquilibrium(m, o);
        expect(next.equilibrium!.loadedDemandWindows).toBeLessThan(2);
        expect(next.rate).toBeLessThanOrEqual(37.5);
    });
    it('keeps the existing latency gate even when strong demand qualifies', () => {
        let m = model();
        Object.assign(m.equilibrium!, {
            baselineMs: 8000,
            recentMs: 10000,
            healthySince: 1000,
            lastSampleWindow: 20,
            lastDecisionAt: 85000
        });
        m = pace(m, 100000);
        m = pace(m, 102000);
        expect(m.equilibrium!.loadedDemandWindows).toBe(2);
        expect(m.rate).toBeLessThanOrEqual(30);
    });
    it('uses up to 25% discovery only with demand and fresh completed evidence', () => {
        const m = model();
        Object.assign(m.equilibrium!, { baselineMs: 8000, recentMs: 8000, healthySince: 1000, lastSampleWindow: 20 });
        const next = pace(m, 100000);
        expect(next.rate).toBe(37.5);
        expect(pace(next, 200000).rate).toBe(37.5);
        const quiet = paceEquilibrium(m, { ...pressure(100000, 0), demand: 0 });
        expect(quiet.rate).toBe(30);
        const small = paceEquilibrium(m, pressure(100000, 1));
        expect(small.rate).toBeGreaterThan(30);
        expect(small.rate).toBeLessThan(32);
    });
    const underused = (window: number, rate = 15) => ({
        ...cohort(window, 200, rate),
        observedWindow: window + 1,
        allowanceSum: 24 * rate * 2,
        demand: 0
    });
    const pressure = (now: number, waiting: number) => ({
        window: now / 2000,
        now,
        windowMs: 2000,
        sent: 60,
        ok: 60,
        latestOk: 20,
        demand: waiting ? 100 : 0,
        bins: {},
        currentRps: 10,
        waiting,
        pending: 2,
        agedPending: 0
    });
    const recovered = () => {
        let m: AdaptiveModel = { ...initialModel(24, 10), equilibrium: initialEquilibrium(24) };
        for (let i = 1; i <= 20; i++) m = learnEquilibrium(m, underused(i));
        m = learnEquilibrium(m, { ...cohort(21, 200, 15, 30), observedWindow: 22 });
        for (const window of [23, 24])
            m = learnEquilibrium(m, { ...cohort(window, 200, 10), observedWindow: window + 1 });
        return m;
    };
    it('retains the achieved healthy rate even when allowance is underused and nobody queues', () => {
        let m = model();
        for (let i = 1; i <= 20; i++) m = learnEquilibrium(m, underused(i));
        expect(m.equilibrium!.healthyRate).toBeCloseTo(15);
        for (let i = 21; i <= 100; i++) m = learnEquilibrium(m, underused(i, 5));
        expect(m.equilibrium!.healthyRate).toBeCloseTo(15);
    });
    it('restores a known healthy rate faster when queued demand is larger', () => {
        const m = recovered();
        const low = paceEquilibrium(m, pressure(54000, 1));
        const high = paceEquilibrium(m, pressure(54000, 100));
        expect(high.rate).toBeGreaterThan(low.rate);
        expect(low.rate).toBeGreaterThan(10);
        expect(high.rate).toBeGreaterThanOrEqual(13);
        expect(high.rate).toBeLessThanOrEqual(15);
        expect(high.equilibrium!.healthyRate).toBeCloseTo(15);
    });
    it('requires fresh completed post-increase work before another recovery increase', () => {
        const first = paceEquilibrium(recovered(), pressure(54000, 100));
        const stale = paceEquilibrium(first, pressure(74000, 100));
        expect(stale.rate).toBe(first.rate);
        let fresh = learnEquilibrium(first, { ...cohort(28, 200, first.rate), observedWindow: 29 });
        fresh = paceEquilibrium(fresh, pressure(60000, 100));
        expect(fresh.rate).toBeCloseTo(15);
        expect(fresh.equilibrium!.mode).toBe('recover');
        fresh = learnEquilibrium(fresh, { ...cohort(31, 200, 15), observedWindow: 32 });
        expect(fresh.equilibrium!.mode).toBe('normal');
        expect(fresh.equilibrium!.healthyRate).toBeCloseTo(15);
    });
    it('does not recover on absence of failures without demand or completed replies', () => {
        const m = recovered();
        expect(paceEquilibrium(m, pressure(70000, 0)).rate).toBe(10);
        expect(paceEquilibrium(m, { ...pressure(70000, 100), ok: 0, latestOk: 0 }).rate).toBe(10);
    });
    it('retains learned capacity through six minutes of one slow reply per minute', () => {
        let m = model();
        for (let i = 1; i <= 50; i++) m = learnEquilibrium(m, cohort(i));
        const allowance = m.rate;
        const average = m.equilibrium!.healthyRate;
        for (let minute = 1; minute <= 6; minute++) {
            const window = 50 + minute * 30;
            m = learnEquilibrium(m, {
                ...cohort(window, 20000),
                sent: 1,
                ok: 1,
                allowanceSum: allowance,
                latencySum: 20000,
                demand: 0
            });
            m = paceEquilibrium(m, {
                window,
                now: (window + 10) * 2000,
                windowMs: 2000,
                sent: 1,
                ok: 1,
                demand: 0,
                bins: {},
                currentRps: 1 / 60,
                waiting: 0,
                pending: 1,
                agedPending: 1
            });
            expect(m.rate).toBe(allowance);
            expect(m.equilibrium!.healthyRate).toBe(average);
        }
    });
    it('does not suppress total-outage evidence after an earlier partial-failure fallback', () => {
        let m = model();
        for (let i = 1; i <= 20; i++) m = learnEquilibrium(m, cohort(i));
        m = learnEquilibrium(m, { ...cohort(21, 8000, 30, 10), observedWindow: 36 });
        expect(m.equilibrium!.mode).toBe('recover');
        m = learnEquilibrium(m, { ...cohort(22, 8000, 30, 60), observedWindow: 37 });
        expect(m.equilibrium!.mode).toBe('outage');
        expect(m.rate).toBe(10);
    });
    it('does not let newer quick successes hide older proven delivery failures', () => {
        let m = model();
        for (let i = 1; i <= 20; i++) m = learnEquilibrium(m, cohort(i));
        m = learnEquilibrium(m, cohort(30, 200));
        const before = m.rate;
        m = learnEquilibrium(m, { ...cohort(25, 8000, 30, 30), observedWindow: 45 });
        expect(m.failures).toBe(30);
        expect(m.rate).toBeLessThan(before);
    });
    it('learns an average throughput instead of retaining the historical maximum', () => {
        let m = model();
        for (let i = 1; i <= 50; i++) m = learnEquilibrium(m, cohort(i, 8000, 40));
        for (let i = 51; i <= 100; i++) m = learnEquilibrium(m, cohort(i, 8000, 20));
        expect(m.equilibrium!.healthyRate).toBeGreaterThan(20);
        expect(m.equilibrium!.healthyRate).toBeLessThan(30);
    });
    it('keeps an eight-second profile despite occasional 200 ms replies', () => {
        let m = model();
        for (let i = 1; i <= 120; i++) m = learnEquilibrium(m, cohort(i, i % 20 === 0 ? 200 : 8000));
        expect(m.equilibrium!.baselineMs).toBeGreaterThan(7400);
        expect(m.equilibrium!.baselineMs).toBeLessThan(8100);
    });
    it('adapts to a healthy 8-to-10-second shift with bounded small corrections', () => {
        let m = model();
        for (let i = 1; i <= 100; i++) m = learnEquilibrium(m, cohort(i));
        const rates: number[] = [];
        for (let i = 101; i <= 200; i++) {
            m = learnEquilibrium(m, cohort(i, 10000, 30));
            const previous = m.rate;
            m = pace(m, (i + 10) * 2000);
            expect(m.rate).toBeGreaterThanOrEqual(previous * 0.98 - 1e-8);
            rates.push(m.rate);
        }
        expect(Math.min(...rates)).toBeGreaterThan(27);
        expect(m.equilibrium!.baselineMs).toBeGreaterThan(9200);
        expect(m.failures).toBe(0);
    });
    it('holds ten during total failure and requires fresh successful cohorts to recover', () => {
        let m = model();
        for (let i = 1; i <= 50; i++) m = learnEquilibrium(m, cohort(i));
        const average = m.equilibrium!.healthyRate;
        m = learnEquilibrium(m, cohort(51, 8000, 30, 60));
        expect(m.rate).toBe(10);
        expect(m.equilibrium!.mode).toBe('outage');
        const barrier = m.equilibrium!.barrierWindow;
        m = learnEquilibrium(m, cohort(50));
        expect(m.equilibrium!.mode).toBe('outage');
        for (let i = barrier + 1; i <= barrier + 2; i++) m = learnEquilibrium(m, cohort(i, 8000, 10));
        expect(m.equilibrium!.mode).toBe('recover');
        expect(m.equilibrium!.healthyRate).toBe(average);
        m = learnEquilibrium(m, { ...cohort(52, 8000, 30, 60), observedWindow: barrier + 15 });
        expect(m.equilibrium!.mode).toBe('recover');
        for (let i = 1; i < 15; i++) {
            const window = barrier + 12 + i * 10;
            m = learnEquilibrium(m, { ...cohort(window, 8000, m.rate), observedWindow: window + 5 });
            m = pace(m, (window + 5) * 2000);
        }
        expect(m.rate).toBeGreaterThan(25);
        expect(m.rate).toBeGreaterThanOrEqual(10);
    });
    it('skips queue-limited timeout health evidence while retaining genuine HTTP errors', () => {
        const timeout = new AxiosError('deadline', 'ECONNABORTED');
        expect(isQueueBudgetTimeout(timeout, 1, 5000)).toBe(true);
        expect(isQueueBudgetTimeout(timeout, 5000, 5000)).toBe(false);
        expect(isQueueBudgetTimeout(new AxiosError('reset', 'ECONNRESET'), 1, 5000)).toBe(false);
        timeout.response = { status: 502 } as AxiosResponse;
        expect(isQueueBudgetTimeout(timeout, 1, 5000)).toBe(false);
    });
});
