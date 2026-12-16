import { tuningDefaults } from '../dispatch/adaptive-tuning';
import { initialOperator } from '../dispatch/operator-policy';
import { connectionSample, fleetSample, podSample, PodSample } from './dashboard-metrics';
import { initialModel } from '../dispatch/adaptive-policy';
import { initialEquilibrium } from '../dispatch/equilibrium-policy';
import { StackHealthService } from '../health/stack-health.service';

describe('operations metric semantics', () => {
    it('reports the default policy without displaying stale pre-upgrade pressure state', () => {
        const model = {
            ...initialModel(15, 10),
            equilibrium: { ...initialEquilibrium(15), healthyRate: 20, baselineMs: 8000, mode: 'recover' as const }
        };
        expect(connectionSample(model, [], 0, 3, 2000, true, 60000)).toMatchObject({
            controller: 'equilibrium',
            mode: 'recover',
            healthyAverage: 20,
            learnedReplyMs: 8000,
            verifiedRate: null,
            growthAllowed: false,
            holdUntil: 0,
            reductions: null
        });
    });
    const pod = (id: string, at: number, load: number | null): PodSample => ({
        id,
        at,
        status: 'ok',
        load,
        sockets: 4,
        bufferedBytes: 20,
        active: 3,
        botCalls: 2,
        slots: 12,
        queued: 1,
        rateLimited: 2,
        retrying: 1,
        rss: 100,
        cpu: 0.5,
        sharedPending: 31
    });
    it('sums only local counters and averages per-pod load, without multiplying shared pending', () => {
        expect(fleetSample([pod('a', 1000, 20), pod('b', 2000, 80)], 3000)).toMatchObject({
            averageLoad: 50,
            peakLoad: 80,
            sockets: 8,
            slots: 24,
            rss: 200,
            sharedPending: 31,
            reportingPods: 2
        });
    });
    it('excludes stale pods and does not turn missing metrics or an empty fleet into zero', () => {
        expect(fleetSample([pod('old', 1000, 100), pod('new', 19000, null)], 20000)).toMatchObject({
            averageLoad: null,
            peakLoad: null,
            slots: 12,
            reportingPods: 1,
            stalePods: 1
        });
        expect(fleetSample([], 20000)).toMatchObject({ averageLoad: null, sockets: null, sharedPending: null });
        expect(fleetSample([pod('a', 19000, 50), pod('b', 19000, null)], 20000).averageLoad).toBeNull();
    });
    it('does not present API memory as whole-stack memory when a peer is unavailable', () => {
        const load = {
            sampledAt: new Date(5000).toISOString(),
            status: 'unavailable',
            loadPercent: null,
            sockets: null,
            bufferedBytes: null,
            roles: { api: { process: { rssBytes: 100, cpuCores: 1 } } },
            global: { dispatch: null }
        } as Awaited<ReturnType<StackHealthService['load']>>;
        expect(podSample('one', load)).toMatchObject({ rss: null, cpu: null, active: null, sharedPending: null });
    });
    it('uses completion-window rates and weighted latency, without changing the model', () => {
        const model = initialModel(40),
            before = JSON.stringify(model);
        const point = connectionSample(
            model,
            [
                { sent: '20', ok: '18', failed: '2', skipped: '3', latencySum: '18000', b4: '18' },
                { sent: '40', ok: '36', latencySum: '72000', b8: '36' },
                {}
            ],
            10,
            4,
            2000,
            true,
            5000
        );
        expect(point).toMatchObject({
            sent: 10,
            completed: 9,
            meanMs: 90000 / 54,
            p95Ms: 2000,
            failed: 2 / 6,
            skipped: 0.5,
            failurePercent: 200 / 56,
            allowance: 40,
            pending: 10,
            waiting: 4
        });
        expect(JSON.stringify(model)).toBe(before);
    });
    it('shows no latency for idle windows and unknown rates when instrumentation is disabled', () => {
        expect(connectionSample(initialModel(8), [], 0, 0, 2000, true, 1)).toMatchObject({
            sent: 0,
            meanMs: null,
            p95Ms: null,
            failurePercent: null
        });
        expect(connectionSample(initialModel(8), [], 0, 0, 2000, false, 1)).toMatchObject({
            sent: null,
            failed: null,
            completed: null
        });
    });
    it('does not make a stale controller fresh or average partially instrumented rollout windows', () => {
        const model = { ...initialModel(8), lastWindow: 12 };
        const point = connectionSample(
            model,
            [{ ok: '10' }, { ok: '10', latencySum: '10000' }],
            0,
            0,
            2000,
            true,
            60000
        );
        expect(point.controllerAt).toBe(24000);
        expect(point.meanMs).toBeNull();
    });
});

it('keeps transport acknowledgments separate from actual replies', () => {
    const sample = connectionSample(initialModel(20), [{ acked: '24', sent: '24' }], 0, 0, 2000, true, Date.now());
    expect(sample).toMatchObject({ acknowledged: 4, completed: 0, meanMs: null, failed: 0 });
});
it('reports sampled fuse pressure separately from the active latch', () => {
    const model = {
        ...initialModel(36),
        operator: initialOperator(36),
        tuning: { ...tuningDefaults(), enabled: true, controller: 'capacitor' as const },
        capacitor: { filtered: 36, guard: null, confirmed: 10, history: [], fuseFailures: 20 }
    };
    const point = connectionSample(model, [], 300, 24, 2000, true, Date.now());
    expect(point).toMatchObject({ fuseActive: false, fuseFailures: 20, fuseThreshold: 20, fuseWindowSeconds: 10 });
});

it('shows full operator queued demand rather than only workers currently polling admission', () => {
    const model = {
        ...initialModel(36),
        operator: { ...initialOperator(36), waiting: 1200, demand: 30, knownSafeRate: 36 }
    };
    const point = connectionSample(model, [], 300, 24, 2000, true, Date.now());
    expect(point).toMatchObject({ controller: 'operator', waiting: 1200, demand: 30, healthyAverage: 36 });
});
