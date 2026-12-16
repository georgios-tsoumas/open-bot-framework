import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
    Activity,
    ArrowDownRight,
    ArrowUpRight,
    ArrowRight,
    Clock3,
    Gauge,
    Layers,
    Pause,
    Play,
    Radio,
    RefreshCw,
    ShieldCheck,
    Waves
} from 'lucide-react';
import { apiClient } from '@/services/api';
import { OperationsData, MetricPoint } from '@/types/dashboard';
import { MetricChart, metric, timeLabel } from '@/components/MetricChart';

const blue = '#818cf8',
    teal = '#14b8a6',
    amber = '#e6a23c',
    red = '#f87171';
const human = (value: unknown) => (typeof value === 'string' ? value.replace(/-/g, ' ') : 'Awaiting evidence');
const num = (p: MetricPoint | null | undefined, key: string) => (typeof p?.[key] === 'number' ? p[key] : null);
function Stat({
    icon: Icon,
    label,
    value,
    unit,
    detail
}: {
    icon: typeof Activity;
    label: string;
    value: string;
    unit?: string;
    detail: string;
}) {
    return (
        <section className="ops-panel">
            <div className="flex items-center justify-between text-content-muted mb-5">
                <span className="text-xs font-medium">{label}</span>
                <Icon className="h-4 w-4" />
            </div>
            <div className="text-3xl font-semibold tracking-tight tabular-nums">
                {value}
                <span className="text-sm font-normal text-content-muted ml-1.5">{unit}</span>
            </div>
            <p className="text-xs text-content-muted mt-3">{detail}</p>
        </section>
    );
}

export function OperationsPage() {
    const [data, setData] = useState<OperationsData | null>(null);
    const [bot, setBot] = useState('');
    const [minutes, setMinutes] = useState(15);
    const [paused, setPaused] = useState(false);
    const [error, setError] = useState('');
    const [refresh, setRefresh] = useState(0);
    const [now, setNow] = useState(Date.now());
    useEffect(() => {
        const t = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(t);
    }, []);
    useEffect(() => {
        if (paused) return;
        let disposed = false;
        let timer: ReturnType<typeof setTimeout>;
        const abort = new AbortController();
        async function read() {
            try {
                const result = await apiClient.getDashboard(bot || undefined, minutes, abort.signal);
                if (!disposed) {
                    setData(result);
                    setError('');
                }
            } catch {
                if (!disposed)
                    setError('Telemetry is unavailable. Showing the last received samples; retrying automatically.');
            } finally {
                if (!disposed) timer = setTimeout(read, 5000);
            }
        }
        void read();
        return () => {
            disposed = true;
            abort.abort();
            clearTimeout(timer);
        };
    }, [bot, minutes, paused, refresh]);
    const conn = data?.connection.latest;
    const ackOnly =
        data?.deliveryMode === 'adaptive' &&
        data.replyTracking === false &&
        (data.adaptiveController === 'operator' || data.adaptiveController === 'capacitor');
    const capacitor = conn?.controller === 'capacitor';
    const operatorMetrics = capacitor || conn?.controller === 'operator';
    const modeLabel =
        data?.deliveryMode === 'fixed'
            ? 'Fixed'
            : data?.deliveryMode === 'adaptive'
              ? data.adaptiveController === 'capacitor'
                  ? 'Adaptive – Capacitor'
                  : data.adaptiveController === 'operator'
                    ? 'Adaptive – Empirical'
                    : 'Adaptive'
              : null;
    const fleet = data?.fleet.latest;
    const currentBot = data?.bots.find(b => b.id === data.selectedBotId);
    const displayNow = paused && data ? data.sampledAt : now;
    const stale = !data || displayNow - data.sampledAt > 15000;
    const connStale = !conn || displayNow - conn.at > 15000;
    const controllerStale =
        connStale ||
        conn?.controllerAt === null ||
        (typeof conn?.controllerAt === 'number' && displayNow - conn.controllerAt > 15000);
    const end = paused && data ? data.sampledAt : now;
    const chart = { start: end - minutes * 60000, end };
    const history = data?.connection.history ?? [];
    const fleetHistory = data?.fleet.history ?? [];
    const usable = !connStale && !stale ? conn : null;
    const healthyProof =
        conn && num(conn, 'verifiedAt') && displayNow - Number(conn.verifiedAt) < Number(conn.proofTtlMs);
    return (
        <div className="space-y-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                    <div className="ops-eyebrow mb-2">Runtime intelligence</div>
                    <h1 className="text-3xl font-semibold tracking-tight">Operations</h1>
                    <p className="text-sm text-content-muted mt-2">From incoming demand to the actual bot reply.</p>
                </div>
                <div className="flex items-center gap-2">
                    <span
                        className={`ops-pill ${error || stale ? 'text-amber-600 dark:text-amber-400' : 'text-teal-700 dark:text-teal-400'}`}
                    >
                        <span className="h-1.5 w-1.5 rounded-full bg-current" />
                        {paused ? 'Paused' : error || stale ? 'Awaiting telemetry' : 'Live · 5s'}
                    </span>
                    <button
                        className="ops-icon"
                        aria-label={paused ? 'Resume live updates' : 'Pause live updates'}
                        onClick={() => setPaused(!paused)}
                    >
                        {paused ? <Play size={15} /> : <Pause size={15} />}
                    </button>
                    <button
                        className="ops-icon"
                        aria-label="Refresh metrics"
                        onClick={() => {
                            setPaused(false);
                            setRefresh(v => v + 1);
                        }}
                    >
                        <RefreshCw size={15} />
                    </button>
                </div>
            </div>
            {error && (
                <div role="alert" className="ops-notice">
                    {error}
                </div>
            )}
            <div className="ops-toolbar flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                    <Radio size={16} className="text-content-muted" />
                    <label htmlFor="connection" className="text-xs font-medium text-content-muted">
                        Bot connection
                    </label>
                    <select
                        id="connection"
                        className="ops-select"
                        value={bot || data?.selectedBotId || ''}
                        onChange={e => {
                            setPaused(false);
                            setBot(e.target.value);
                            setData(null);
                        }}
                    >
                        <option value="" disabled>
                            {data?.bots.length ? 'Select connection' : 'No connections yet'}
                        </option>
                        {data?.bots.map(b => (
                            <option value={b.id} key={b.id}>
                                {b.handle}
                                {b.dummy ? ' · dummy' : ''}
                            </option>
                        ))}
                    </select>
                    {modeLabel && (
                        <span className="rounded-full bg-surface-muted px-3 py-1 text-xs font-medium">{modeLabel}</span>
                    )}
                    {currentBot && (
                        <Link
                            className="text-xs text-content-muted hover:text-primary-500 flex items-center gap-1"
                            to={`/bots/${currentBot.id}`}
                        >
                            Configure <ArrowRight size={12} />
                        </Link>
                    )}
                </div>
                <div className="flex gap-1" aria-label="History window">
                    {[5, 15, 60].map(m => (
                        <button
                            key={m}
                            aria-pressed={minutes === m}
                            className={`px-3 py-1.5 rounded-lg text-xs font-medium ${minutes === m ? 'bg-primary-600 text-white' : 'text-content-muted hover:bg-surface-muted'}`}
                            onClick={() => {
                                setPaused(false);
                                setMinutes(m);
                            }}
                        >
                            {m === 60 ? '1 hour' : `${m} min`}
                        </button>
                    ))}
                </div>
            </div>
            {data && (!data.adaptiveEnabled || currentBot?.dummy || !conn) && (
                <div className="ops-notice">
                    {data.deliveryMode === 'fixed'
                        ? `Fixed throughput: ${data.fixedRate} msg/s shared across workers. Automatic adaptation is off; deployment caps and cooldowns still apply.`
                        : !data.adaptiveEnabled
                          ? 'Adaptive throughput is disabled. The deployment rate limit applies; 0 means no static cap.'
                          : currentBot?.dummy
                            ? 'This connection uses the built-in dummy responder and bypasses adaptive dispatch.'
                            : 'No adaptive samples for this connection yet. History begins when it receives traffic.'}
                </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                <Stat
                    icon={Waves}
                    label={ackOnly ? 'Acknowledged POSTs' : 'Actual bot throughput'}
                    value={metric(ackOnly ? usable?.acknowledged : usable?.completed)}
                    unit={ackOnly ? 'ACKs/s' : 'replies/s'}
                    detail={`Sending ${metric(usable?.sent)} /s · allowance ${metric(usable?.allowance)} /s`}
                />
                <Stat
                    icon={Clock3}
                    label="Actual reply latency"
                    value={ackOnly ? 'Off' : metric(usable?.meanMs, 0)}
                    unit={ackOnly ? '' : 'ms avg'}
                    detail={
                        ackOnly
                            ? 'No replies required · recovery uses POST acknowledgments'
                            : `P95 ${metric(usable?.p95Ms, 0)} ms · completed replies`
                    }
                />
                <Stat
                    icon={ShieldCheck}
                    label={ackOnly ? 'Failed POST attempts' : 'Failed reply observations'}
                    value={metric(ackOnly ? usable?.failed : usable?.failurePercent)}
                    unit={ackOnly ? '/s' : '%'}
                    detail={
                        ackOnly
                            ? 'Failed deliveries and retries'
                            : `${metric(usable?.failed)} /s · missing replies or terminal failures`
                    }
                />
                <Stat
                    icon={Gauge}
                    label="Average pod load"
                    value={metric(stale ? null : fleet?.averageLoad)}
                    unit="%"
                    detail={`Peak ${metric(stale ? null : fleet?.peakLoad)}% · ${metric(fleet?.reportingPods, 0)} reporting pods`}
                />
            </div>
            <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_320px] gap-4">
                <MetricChart
                    {...chart}
                    title="Adaptive throughput"
                    description={
                        ackOnly
                            ? 'Shared allowance, actual sends and successful POST acknowledgments. Reply tracking is disabled.'
                            : 'Shared allowance, actual sends and tracked replies.'
                    }
                    data={history}
                    unit="messages / second"
                    series={[
                        { key: 'allowance', label: 'Allowed', color: blue, dashed: true },
                        ...(operatorMetrics ? [{ key: 'demand', label: 'Incoming', color: '#a78bfa' }] : []),
                        { key: 'sent', label: 'Sent', color: amber },
                        ackOnly
                            ? { key: 'acknowledged', label: 'Acknowledged', color: teal }
                            : { key: 'completed', label: 'Replied', color: teal }
                    ]}
                />
                <section className="ops-panel flex flex-col">
                    <div className="flex justify-between items-center">
                        <h2 className="text-sm font-semibold">Controller state</h2>
                        <Activity size={16} className="text-primary-400" />
                    </div>
                    <div className="flex items-center gap-2 mt-5">
                        <span className="ops-pill text-primary-500 capitalize">
                            {data?.deliveryMode === 'fixed'
                                ? 'Fixed'
                                : controllerStale
                                  ? 'No fresh sample'
                                  : human(conn?.mode)}
                        </span>
                        {data?.deliveryMode !== 'fixed' && conn?.drainRequired === true && (
                            <span className="ops-pill text-amber-600 dark:text-amber-400">Draining</span>
                        )}
                    </div>
                    <p className="text-sm font-medium mt-4 capitalize">
                        {data?.deliveryMode === 'fixed' ? `${data.fixedRate} msg/s configured` : human(conn?.reason)}
                    </p>
                    <p className="text-xs text-content-muted mt-2 leading-relaxed">
                        {data?.deliveryMode === 'fixed'
                            ? 'Automatic probes and rate adaptation are disabled. Learning history is retained for returning to Adaptive mode.'
                            : controllerStale
                              ? 'Waiting for a fresh controller observation.'
                              : capacitor
                                ? conn?.fuseActive
                                    ? 'Fuse tripped. Recovery requires a clean period and a successful POST. A tracked reply is also required when reply tracking is on.'
                                    : 'The RC filter smooths demand. The limiter controls recovery after a failure.'
                                : operatorMetrics
                                  ? 'Demand drives additive probes. Transport errors hold or reduce the rate; missing replies trigger emergency cuts.'
                                  : conn?.drainRequired
                                    ? 'Holding upward probes until excess pending work clears.'
                                    : conn?.growthAllowed
                                      ? 'Fresh evidence permits a throughput probe.'
                                      : 'Collecting evidence before allowing more traffic.'}
                    </p>
                    {data?.deliveryMode !== 'fixed' && (
                        <dl className="mt-5 space-y-3 text-xs">
                            <div className="flex justify-between">
                                <dt className="text-content-muted">
                                    {operatorMetrics
                                        ? 'Successful-batch rate'
                                        : conn?.controller === 'equilibrium'
                                          ? 'Learned healthy average'
                                          : `Verified capacity ${healthyProof ? '' : '(expired / absent)'}`}
                                </dt>
                                <dd className="font-mono">
                                    {metric(
                                        ['operator', 'capacitor', 'equilibrium'].includes(String(conn?.controller))
                                            ? conn?.healthyAverage
                                            : conn?.verifiedRate
                                    )}{' '}
                                    /s
                                </dd>
                            </div>
                            <div className="flex justify-between">
                                <dt className="text-content-muted">
                                    {operatorMetrics
                                        ? 'Incoming demand (msg/s)'
                                        : conn?.controller === 'equilibrium'
                                          ? 'Learned reply baseline (ms)'
                                          : 'Consecutive pressure warnings'}
                                </dt>
                                <dd className="font-mono">
                                    {metric(
                                        operatorMetrics
                                            ? conn?.demand
                                            : conn?.controller === 'equilibrium'
                                              ? conn?.learnedReplyMs
                                              : conn?.warningWindows,
                                        0
                                    )}
                                </dd>
                            </div>
                            {capacitor ? (
                                <>
                                    <div className="flex justify-between">
                                        <dt className="text-content-muted">RC filter (msg/s)</dt>
                                        <dd className="font-mono">{metric(conn?.capacitorFiltered)}</dd>
                                    </div>
                                    <div className="flex justify-between">
                                        <dt className="text-content-muted">Limiter (msg/s)</dt>
                                        <dd className="font-mono">
                                            {conn?.capacitorLimit == null ? 'Inactive' : metric(conn.capacitorLimit)}
                                        </dd>
                                    </div>
                                    <div className="flex justify-between">
                                        <dt className="text-content-muted">Transport fuse</dt>
                                        <dd className="font-mono">{conn?.fuseActive ? 'Tripped' : 'Ready'}</dd>
                                    </div>
                                    {!conn?.fuseActive &&
                                        conn?.fuseFailures != null &&
                                        conn?.fuseWindowSeconds != null &&
                                        conn?.fuseThreshold != null && (
                                            <div className="flex justify-between gap-2">
                                                <dt className="text-content-muted">
                                                    Fuse failures ({conn.fuseWindowSeconds} s)
                                                </dt>
                                                <dd className="font-mono">
                                                    {conn.fuseFailures} / {Number(conn.fuseThreshold) + 1}
                                                </dd>
                                            </div>
                                        )}
                                </>
                            ) : (
                                <>
                                    <div className="flex justify-between">
                                        <dt className="text-content-muted">
                                            {operatorMetrics
                                                ? 'Dangerous boundary (msg/s)'
                                                : conn?.controller === 'equilibrium'
                                                  ? 'Recovery confirmations'
                                                  : 'Drain confirmations'}
                                        </dt>
                                        <dd className="font-mono">
                                            {operatorMetrics
                                                ? metric(conn?.redZone)
                                                : `${metric(conn?.drainWindows, 0)} / 2`}
                                        </dd>
                                    </div>
                                    <div className="flex justify-between">
                                        <dt className="text-content-muted">Growth hold remaining</dt>
                                        <dd className="font-mono">
                                            {metric(
                                                conn ? Math.max(0, Number(conn.holdUntil) - displayNow) / 1000 : null
                                            )}
                                            s
                                        </dd>
                                    </div>
                                </>
                            )}
                        </dl>
                    )}
                    <div className="mt-auto pt-5 text-[11px] text-content-muted">
                        {data?.deliveryMode === 'fixed'
                            ? 'Showing current saved configuration'
                            : conn
                              ? `Observed ${timeLabel(conn.at)}`
                              : 'No controller observation yet'}
                    </div>
                </section>
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <MetricChart
                    {...chart}
                    title="Reply latency"
                    description="Dispatch to actual correlated reply, including legitimate LLM waits. P95 uses 250 ms buckets, capped at 32 s."
                    data={history}
                    unit="milliseconds"
                    series={[
                        { key: 'meanMs', label: 'Average', color: teal },
                        { key: 'p95Ms', label: 'P95', color: blue }
                    ]}
                />
                <MetricChart
                    {...chart}
                    title="Backpressure & slow replies"
                    description={
                        operatorMetrics
                            ? 'Queued requests wait behind the shared sending allowance. Slow replies alone do not reduce it.'
                            : conn?.controller === 'equilibrium'
                              ? 'Queued demand sizes recovery steps; fresh completed replies are required before increasing again.'
                              : 'Expected slow work comes from the learned healthy profile. Excess work can hold growth or trigger a retreat.'
                    }
                    data={history}
                    unit="requests"
                    series={[
                        { key: 'expectedSlow', label: 'Expected slow', color: teal, dashed: true },
                        { key: 'observedSlow', label: 'Observed slow', color: amber },
                        {
                            key: 'waiting',
                            label: operatorMetrics ? 'Dispatch queue' : 'Admission queue',
                            color: blue
                        }
                    ]}
                />
                <MetricChart
                    {...chart}
                    title="Replies still in flight"
                    description="Only activities selected in the bot’s reply expectations count toward pending replies."
                    data={history}
                    unit="requests"
                    series={[
                        { key: 'pending', label: 'Awaiting reply', color: blue },
                        { key: 'probeExposure', label: 'Probe exposure', color: amber },
                        { key: 'probeBudget', label: 'Probe budget', color: teal, dashed: true }
                    ]}
                />
                <MetricChart
                    {...chart}
                    title="Failure feedback"
                    description="Terminal or timed-out reply observations. Ambiguous and retried samples are excluded from learning."
                    data={history}
                    unit="observations / second"
                    series={[
                        { key: 'failed', label: 'Failed', color: red },
                        { key: 'skipped', label: 'Excluded', color: amber }
                    ]}
                />
            </div>
            <section className="ops-panel">
                <div className="flex items-center justify-between mb-5">
                    <div>
                        <h2 className="font-semibold text-sm">Why throughput changed</h2>
                        <p className="text-xs text-content-muted mt-1">
                            Atomic decisions across all workers · newest first · up to 300 retained events
                        </p>
                    </div>
                    <span className="ops-pill">{data?.connection.events.length ?? 0} events</span>
                </div>
                <div className="max-h-80 overflow-auto">
                    {!data?.connection.events.length ? (
                        <p className="text-sm text-content-muted py-8 text-center">
                            Rate changes will appear here with their measured cause.
                        </p>
                    ) : (
                        <table className="ops-table">
                            <thead>
                                <tr>
                                    <th>Time</th>
                                    <th>Decision</th>
                                    <th>Allowance /s</th>
                                    <th>Evidence at decision</th>
                                </tr>
                            </thead>
                            <tbody>
                                {data.connection.events.map((event, index) => {
                                    const down = Number(event.to) < Number(event.from);
                                    return (
                                        <tr key={`${event.at}-${index}`}>
                                            <td className="font-mono whitespace-nowrap">{timeLabel(event.at)}</td>
                                            <td>
                                                <span
                                                    className={`inline-flex items-center gap-2 capitalize ${down ? 'text-amber-600 dark:text-amber-400' : 'text-teal-700 dark:text-teal-400'}`}
                                                >
                                                    {down ? <ArrowDownRight size={15} /> : <ArrowUpRight size={15} />}
                                                    {human(event.reason)}
                                                </span>
                                            </td>
                                            <td className="font-mono whitespace-nowrap">
                                                {metric(event.from)} → {metric(event.to)}
                                            </td>
                                            <td className="text-content-muted">
                                                {event.observedSlow == null
                                                    ? 'Reply / cohort evidence'
                                                    : `${metric(event.observedSlow, 0)} slow · ${metric(event.expectedSlow)} expected`}
                                                {event.drainRequired === true ? ' · drain required' : ''}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    )}
                </div>
            </section>
            <div className="flex items-center gap-3 pt-3">
                <Layers size={18} className="text-content-muted" />
                <h2 className="text-lg font-semibold">Fleet capacity</h2>
                <span className="text-xs text-content-muted">Across reporting OBF pods</span>
            </div>
            {!data?.stackMode && data && (
                <div className="ops-notice">
                    Whole-pod metrics require the production stack launcher. Adaptive connection history is independent
                    of this.
                </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <Stat
                    icon={Layers}
                    label="Worker slots"
                    value={metric(stale ? null : fleet?.active, 0)}
                    unit={`/ ${metric(fleet?.slots, 0)}`}
                    detail={`${metric(fleet?.botCalls, 0)} active bot HTTP calls`}
                />
                <Stat
                    icon={Radio}
                    label="WebSocket connections"
                    value={metric(stale ? null : fleet?.sockets, 0)}
                    detail={`${metric(typeof fleet?.bufferedBytes === 'number' ? fleet.bufferedBytes / 1024 : null)} KiB buffered`}
                />
                <Stat
                    icon={Pause}
                    label="Waiting for admission"
                    value={metric(stale ? null : fleet?.rateLimited, 0)}
                    detail={`${metric(fleet?.retrying, 0)} tasks in retry backoff · ${metric(fleet?.sharedPending, 0)} shared pending`}
                />
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <MetricChart
                    {...chart}
                    title="Pod utilization"
                    description="Average and peak of each pod’s highest capacity ratio. Missing roles stay unknown, never zero."
                    data={fleetHistory}
                    unit="percent"
                    series={[
                        { key: 'averageLoad', label: 'Average', color: blue },
                        { key: 'peakLoad', label: 'Peak', color: amber }
                    ]}
                />
                <MetricChart
                    {...chart}
                    title="Worker pressure"
                    description="Local active and waiting tasks summed across fresh pods. Shared Kafka dispatch counters are not added per pod."
                    data={fleetHistory}
                    unit="tasks / slots"
                    series={[
                        { key: 'slots', label: 'Available slots', color: teal, dashed: true },
                        { key: 'active', label: 'Active', color: blue },
                        { key: 'rateLimited', label: 'Throttled', color: amber },
                        { key: 'retrying', label: 'Retrying', color: red }
                    ]}
                />
            </div>
            <section className="ops-panel">
                <div className="flex justify-between mb-4">
                    <h2 className="font-semibold text-sm">Instance inventory</h2>
                    <span className="text-xs text-content-muted">
                        Capacity samples · not Kubernetes readiness · stale after 15s
                    </span>
                </div>
                <div className="overflow-x-auto">
                    <table className="ops-table">
                        <thead>
                            <tr>
                                <th>Instance</th>
                                <th>Sample</th>
                                <th>Load</th>
                                <th>Workers</th>
                                <th>Sockets</th>
                                <th>RSS</th>
                                <th>CPU cores</th>
                            </tr>
                        </thead>
                        <tbody>
                            {data?.fleet.pods.map(p => (
                                <tr key={String(p.id)}>
                                    <td className="font-mono max-w-64 truncate" title={String(p.id)}>
                                        {String(p.id)}
                                    </td>
                                    <td>
                                        <span
                                            className={`ops-pill ${displayNow - p.at > 15000 ? 'text-amber-600' : 'text-content-muted'}`}
                                        >
                                            {displayNow - p.at > 15000 ? 'stale' : human(p.status)}
                                        </span>
                                    </td>
                                    <td>{metric(p.load)}%</td>
                                    <td>
                                        {metric(p.active, 0)} / {metric(p.slots, 0)}
                                        {p.capacityLimited ? ' · at limit' : ''}
                                    </td>
                                    <td>{metric(p.sockets, 0)}</td>
                                    <td>{metric(typeof p.rss === 'number' ? p.rss / 1048576 : null)} MiB</td>
                                    <td>{metric(p.cpu, 2)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    {!data?.fleet.pods.length && (
                        <p className="text-sm text-content-muted text-center py-8">No pod samples available yet.</p>
                    )}
                </div>
            </section>
            <footer className="flex flex-wrap justify-between gap-2 text-[11px] text-content-muted pb-3">
                <span>60-minute rolling history · existing Redis · no conversation content stored</span>
                <span>{data ? `Last fetch ${timeLabel(data.sampledAt)}` : 'Connecting to telemetry…'}</span>
            </footer>
        </div>
    );
}
