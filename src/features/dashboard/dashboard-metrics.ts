import { AdaptiveModel } from '../dispatch/adaptive-policy';
import { StackHealthService } from '../health/stack-health.service';

export type Point = { at: number; [key: string]: number | string | boolean | null };
export type PodSample = Point & { id: string; status: string };
const sum = (values: Array<number | null | undefined>) =>
    values.length && values.every(v => typeof v === 'number' && Number.isFinite(v))
        ? (values as number[]).reduce((a, b) => a + b, 0)
        : null;

/** Local capacities are additive. Shared dispatch pending is read once, never summed. */
export function podSample(id: string, load: Awaited<ReturnType<StackHealthService['load']>>): PodSample {
    const worker = load.roles.worker?.worker;
    const processes = [load.roles.api.process, load.roles.gateway?.process, load.roles.worker?.process];
    return {
        id,
        at: Date.parse(load.sampledAt),
        status: load.status,
        load: load.loadPercent,
        sockets: load.sockets,
        bufferedBytes: load.bufferedBytes,
        active: worker?.activeTasks ?? null,
        botCalls: worker?.activeBotRequests ?? null,
        slots: worker?.concurrency ?? null,
        queued: worker?.queuedTasks ?? null,
        rateLimited: worker?.rateLimitedTasks ?? null,
        retrying: worker?.retryingTasks ?? null,
        retries: worker?.retryAttempts ?? null,
        capacityLimited: worker?.capacityLimited ?? null,
        rss: sum(processes.map(p => p?.rssBytes)),
        cpu: sum(processes.map(p => p?.cpuCores)),
        sharedPending: load.global.dispatch?.pending ?? null
    };
}

export function fleetSample(pods: PodSample[], now: number): Point {
    const fresh = pods.filter(p => now - p.at <= 15000 && p.at <= now + 1000);
    const result: Point = { at: now, reportingPods: fresh.length, stalePods: pods.length - fresh.length };
    for (const key of [
        'sockets',
        'bufferedBytes',
        'active',
        'botCalls',
        'slots',
        'queued',
        'rateLimited',
        'retrying',
        'rss',
        'cpu'
    ])
        result[key] = sum(fresh.map(p => p[key] as number | null));
    const loads = fresh.map(p => p.load as number | null);
    const total = sum(loads);
    result.averageLoad = total === null ? null : total / fresh.length;
    result.peakLoad = total === null ? null : Math.max(...(loads as number[]));
    // Most recent available observation of the SAME shared counter.
    result.sharedPending =
        [...fresh].sort((a, b) => b.at - a.at).find(p => p.sharedPending !== null)?.sharedPending ?? null;
    return result;
}

/** Completed-window rates are shared per connection, independent of replica count. */
export function connectionSample(
    model: AdaptiveModel,
    signals: Record<string, string>[],
    pending: number,
    waiting: number,
    windowMs: number,
    measured: boolean,
    now: number
): Point {
    const totals: Record<string, number> = {};
    for (const signal of signals) for (const [k, v] of Object.entries(signal)) totals[k] = (totals[k] || 0) + Number(v);
    const ok = totals.ok || 0;
    let count = 0;
    let p95: number | null = null;
    for (let bin = 1; bin <= 128; bin++) {
        count += totals[`b${bin}`] || 0;
        if (ok && count >= ok * 0.95) {
            p95 = bin * 250;
            break;
        }
    }
    const seconds = (3 * windowMs) / 1000;
    const operator = model.operator;
    const e = model.equilibrium;
    const g = e ? undefined : model.guard;
    const r = e ? undefined : model.recovery;
    return {
        at: now,
        controllerAt:
            operator?.lastTickAt ??
            ((g?.lastWindow ?? model.lastWindow) >= 0 ? (g?.lastWindow ?? model.lastWindow) * windowMs : null),
        allowance: model.rate,
        adaptiveEnabled: model.tuning?.enabled ?? true,
        settingsRevision: model.settingsRevision ?? 0,
        controller: operator ? (model.tuning?.controller ?? 'operator') : e ? 'equilibrium' : 'legacy',
        capacitorLimit: model.tuning?.controller === 'capacitor' ? (model.capacitor?.guard?.limit ?? null) : null,
        capacitorFiltered: model.tuning?.controller === 'capacitor' ? (model.capacitor?.filtered ?? null) : null,
        fuseActive: model.tuning?.controller === 'capacitor' && !!model.capacitor?.trip,
        fuseFailures: model.tuning?.controller === 'capacitor' ? (model.capacitor?.fuseFailures ?? null) : null,
        fuseThreshold: model.tuning?.controller === 'capacitor' ? (model.tuning.capacitorFuseThreshold ?? null) : null,
        fuseWindowSeconds:
            model.tuning?.controller === 'capacitor' ? (model.tuning.capacitorFuseWindowSeconds ?? null) : null,
        demand: operator?.demand ?? null,
        redZone: operator?.redZone ?? null,
        healthyAverage: operator?.knownSafeRate ?? e?.healthyRate ?? null,
        learnedReplyMs: e?.baselineMs ?? null,
        recentReplyMs: e?.recentMs ?? null,
        sent: measured ? (totals.sent || 0) / seconds : null,
        completed: measured ? ok / seconds : null,
        acknowledged: measured ? (totals.acked || 0) / seconds : null,
        failed: measured ? (totals.failed || 0) / seconds : null,
        skipped: measured ? (totals.skipped || 0) / seconds : null,
        meanMs:
            measured && ok && signals.every(signal => !Number(signal.ok) || signal.latencySum !== undefined)
                ? totals.latencySum / ok
                : null,
        p95Ms: measured ? p95 : null,
        failurePercent:
            measured && ok + (totals.failed || 0) > 0
                ? (100 * (totals.failed || 0)) / (ok + (totals.failed || 0))
                : null,
        pending,
        waiting: operator?.waiting ?? waiting,
        expectedSlow: r?.backlogExpectedSlow ?? null,
        observedSlow: r?.backlogObservedSlow ?? null,
        excessSlow: r?.backlogExcess ?? null,
        freshExpectedSlow: r?.expectedSlowPending ?? null,
        freshObservedSlow: r?.observedSlowPending ?? null,
        drainRequired: r?.drainRequired ?? false,
        drainWindows: e?.outageHealthyWindows ?? r?.drainHealthyWindows ?? 0,
        growthAllowed: operator
            ? ['ramp', 'probe', 'recover'].includes(operator.mode)
            : e
              ? e.mode !== 'outage' &&
                now >= e.holdUntil &&
                !!e.healthySince &&
                e.lastSampleWindow > (e.lastGrowthWindow ?? -1)
              : (g?.growthAllowed ?? false),
        warningWindows: g?.warningWindows ?? 0,
        holdUntil: operator?.nextAt ?? e?.holdUntil ?? g?.holdUntil ?? 0,
        verifiedRate: operator?.knownSafeRate ?? r?.verifiedRate ?? null,
        verifiedAt: r?.verifiedAt ?? null,
        proofTtlMs: r?.capacityTtlMs ?? null,
        probeBudget: r?.probeBudget ?? null,
        probeExposure: r?.probeExposure ?? null,
        feedbackHorizonMs: r?.feedbackHorizonMs ?? null,
        mode: operator?.mode ?? e?.mode ?? r?.mode ?? 'learning',
        reason: model.reason,
        reductions: operator
            ? operator.emergencyEntries
            : e
              ? null
              : (g?.retreats || 0) + (model.errorProbe?.retreats || 0)
    };
}
