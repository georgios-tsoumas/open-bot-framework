import { useId, useState } from 'react';
import { MetricPoint } from '@/types/dashboard';

export const metric = (v: unknown, digits = 1) =>
    typeof v === 'number' && Number.isFinite(v) ? v.toLocaleString(undefined, { maximumFractionDigits: digits }) : '—';
export const timeLabel = (at: number) =>
    new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
export interface Series {
    key: string;
    label: string;
    color: string;
    dashed?: boolean;
}

export function MetricChart({
    title,
    description,
    data,
    series,
    unit,
    start,
    end
}: {
    title: string;
    description: string;
    data: MetricPoint[];
    series: Series[];
    unit: string;
    start: number;
    end: number;
}) {
    const id = useId();
    const [hover, setHover] = useState<number | null>(null);
    const width = 620,
        height = 190,
        left = 44,
        right = 10,
        top = 14,
        bottom = 28;
    const chartW = width - left - right,
        chartH = height - top - bottom;
    const points = data.filter(point => point.at >= start && point.at <= end);
    const values = points.flatMap(p => series.map(s => p[s.key]).filter((v): v is number => typeof v === 'number'));
    const peak = Math.max(1, ...values) * 1.08;
    const magnitude = 10 ** Math.floor(Math.log10(peak));
    const max = Math.ceil(peak / magnitude) * magnitude;
    const x = (at: number) => left + ((at - start) / Math.max(1, end - start)) * chartW;
    const y = (v: number) => top + chartH - (v / max) * chartH;
    const paths = (key: string) => {
        let path = '',
            prior: MetricPoint | undefined;
        for (const point of points) {
            const v = point[key];
            if (typeof v !== 'number') {
                prior = undefined;
                continue;
            }
            path += `${!prior || point.at - prior.at > 15000 ? 'M' : 'L'}${x(point.at)},${y(v)} `;
            prior = point;
        }
        return path;
    };
    const selected = hover === null ? points[points.length - 1] : points[Math.min(hover, points.length - 1)];
    return (
        <section className="ops-panel min-w-0" aria-labelledby={id}>
            <div className="flex justify-between gap-3 mb-1">
                <h3 id={id} className="font-semibold text-sm">
                    {title}
                </h3>
                <span className="ops-eyebrow">{unit}</span>
            </div>
            <p className="text-xs text-content-muted leading-relaxed mb-4">{description}</p>
            <div className="relative">
                <svg
                    viewBox={`0 0 ${width} ${height}`}
                    className="w-full overflow-visible"
                    role="img"
                    aria-label={`${title}. ${values.length ? 'Use the sample slider below to inspect values.' : 'No samples available.'}`}
                    onMouseLeave={() => setHover(null)}
                    onMouseMove={e => {
                        if (!points.length) return;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const at =
                            start + ((((e.clientX - rect.left) / rect.width) * width - left) / chartW) * (end - start);
                        setHover(
                            points.reduce(
                                (best, p, index) =>
                                    Math.abs(p.at - at) < Math.abs(points[best].at - at) ? index : best,
                                0
                            )
                        );
                    }}
                >
                    {[0, 0.5, 1].map(f => (
                        <g key={f}>
                            <line
                                x1={left}
                                x2={width - right}
                                y1={y(max * f)}
                                y2={y(max * f)}
                                stroke="currentColor"
                                className="text-border"
                                strokeDasharray="3 5"
                            />
                            <text
                                x={left - 8}
                                y={y(max * f) + 4}
                                textAnchor="end"
                                fontSize="10"
                                fill="currentColor"
                                className="text-content-muted"
                            >
                                {metric(max * f)}
                            </text>
                        </g>
                    ))}
                    {series.map(s => (
                        <path
                            key={s.key}
                            d={paths(s.key)}
                            fill="none"
                            stroke={s.color}
                            strokeWidth="2.2"
                            strokeLinejoin="round"
                            strokeLinecap="round"
                            strokeDasharray={s.dashed ? '5 5' : undefined}
                        />
                    ))}
                    {[start, start + (end - start) / 2, end].map((at, i) => (
                        <text
                            key={at}
                            x={x(at)}
                            y={height - 5}
                            textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}
                            fontSize="10"
                            fill="currentColor"
                            className="text-content-muted"
                        >
                            {new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </text>
                    ))}
                    {hover !== null && selected && (
                        <line
                            x1={x(selected.at)}
                            x2={x(selected.at)}
                            y1={top}
                            y2={top + chartH}
                            stroke="currentColor"
                            className="text-content-subtle"
                            strokeDasharray="3 3"
                        />
                    )}
                </svg>
                {!values.length && (
                    <div className="absolute inset-0 flex items-center justify-center">
                        <span className="rounded-lg bg-surface-raised px-4 py-2 text-xs text-content-muted">
                            Waiting for measured samples
                        </span>
                    </div>
                )}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-2 mt-3 min-h-5">
                {series.map(s => (
                    <span key={s.key} className="flex items-center gap-1.5 text-xs text-content-muted">
                        <span className="h-1.5 w-3 rounded-full" style={{ background: s.color }} />
                        {s.label}
                        <strong className="font-mono font-medium text-content">{metric(selected?.[s.key])}</strong>
                    </span>
                ))}
            </div>
            {points.length > 1 && (
                <div className="flex items-center gap-3 mt-3">
                    <input
                        aria-label={`Inspect ${title} samples`}
                        type="range"
                        min={0}
                        max={points.length - 1}
                        value={hover ?? points.length - 1}
                        onChange={e => setHover(Number(e.target.value))}
                        className="min-w-0 flex-1 h-1 accent-indigo-500"
                    />
                    <span className="font-mono text-[10px] text-content-muted">
                        {selected ? timeLabel(selected.at) : ''}
                    </span>
                </div>
            )}
        </section>
    );
}
