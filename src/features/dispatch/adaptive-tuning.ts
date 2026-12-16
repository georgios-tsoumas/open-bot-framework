import { ConfigService } from '@nestjs/config';

const field = (label: string, value: number, min: number, max: number, unit: string, group: string, help: string) => ({
    label,
    default: value,
    min,
    max,
    unit,
    group,
    help
});
export const tuningFields = {
    capacitorFuseThreshold: field(
        'Slow-blow fuse threshold',
        20,
        0,
        10000,
        'failures',
        'Capacitor',
        'Number of qualifying POST failures tolerated across all workers. The next failure trips the fuse. Set 0 to trip on the first failure.'
    ),
    capacitorFuseWindowSeconds: field(
        'Slow-blow fuse window',
        10,
        1,
        300,
        's',
        'Capacitor',
        'Rolling window for 502s, connection resets and full POST timeouts. Each failed retry counts. Recovery requires 10 clean seconds and a successful POST. With reply tracking enabled it also requires a correlated reply.'
    ),
    capacitorFilterSeconds: field(
        'RC time constant',
        3.926084794923841,
        0.1,
        120,
        's',
        'Capacitor',
        'Smoothing time for rising and falling demand. Longer values reduce the effect of traffic spikes.'
    ),
    capacitorResistanceSeconds: field(
        'Queue resistance',
        5,
        1,
        120,
        's',
        'Capacitor',
        'Divide the number waiting by this interval to sustain the current rate as arrivals fall.'
    ),
    capacitorReleaseSeconds: field(
        'Limiter release',
        10,
        1,
        120,
        's',
        'Capacitor',
        'Time constant for returning toward the sustained rate after the fuse resets.'
    ),
    capacitorHeadroomPercent: field(
        'Limiter headroom',
        5,
        0,
        90,
        '%',
        'Capacitor',
        'Reserve this share of demonstrated throughput during recovery.'
    ),
    emergencyProtectionMs: field(
        'Emergency protection',
        120000,
        1000,
        86400000,
        'ms',
        'Recovery',
        'Time after the last cut before healthy recovery can probe past the emergency ceiling.'
    ),
    fixedRate: field(
        'Fixed sending rate',
        10,
        10,
        100000,
        'msg/s',
        'Admission',
        'Used in Fixed mode. Shared across all workers for this connection; deployment caps and cooldowns still apply.'
    ),
    minimumRate: field(
        'Minimum allowance',
        10,
        10,
        100000,
        'msg/s',
        'Admission',
        'Shared across all workers for this connection, including outages.'
    ),
    initialRate: field(
        'Cold-start allowance',
        10,
        10,
        100000,
        'msg/s',
        'Admission',
        'Applies only when creating a new learned model; does not reset existing learning.'
    ),
    replyTimeoutMs: field(
        'Reply deadline',
        120000,
        1000,
        300000,
        'ms',
        'Admission',
        'Applies only to activities selected for reply tracking. Changes affect new requests.'
    ),
    maxPending: field(
        'Maximum pending replies',
        4096,
        1,
        100000,
        'requests',
        'Admission',
        'Bounds tracked outstanding replies per connection.'
    ),
    minReplies: field(
        'Minimum completed samples',
        8,
        1,
        10000,
        'replies',
        'Evidence',
        'Required for qualified learning and growth evidence.'
    ),
    outageFailurePercent: field(
        'Outage failure threshold',
        90,
        50,
        100,
        '%',
        'Backoff',
        'Failure fraction of a qualified cohort that activates outage handling.'
    ),
    outageHealthyWindows: field(
        'Outage recovery confirmations',
        2,
        1,
        20,
        'cohorts',
        'Recovery',
        'Fresh complete successful cohorts required before leaving outage mode.'
    ),
    backoffPercent: field(
        'Error backoff',
        20,
        1,
        90,
        '%',
        'Backoff',
        'Maximum retained rate is current allowance minus this percentage after a loss decision.'
    ),
    fallbackPercent: field(
        'Healthy-average fallback',
        90,
        10,
        100,
        '%',
        'Backoff',
        'Fraction of the learned healthy average used as the error fallback ceiling.'
    ),
    boundaryRetentionMs: field(
        'Failure-boundary memory',
        60000,
        1000,
        3600000,
        'ms',
        'Backoff',
        'How long a discovered failure boundary restricts recovery.'
    ),
    holdMinimumMs: field(
        'Minimum growth hold after loss',
        10000,
        1000,
        300000,
        'ms',
        'Backoff',
        'Minimum settling time before upward probes resume.'
    ),
    holdLatencyMultiplier: field(
        'Loss hold / learned reply time',
        2,
        0,
        10,
        '×',
        'Backoff',
        'The hold also covers this multiple of the learned reply duration.'
    ),
    baselineHalfLifeMs: field(
        'Learned delay half-life',
        120000,
        1000,
        3600000,
        'ms',
        'Learning',
        'Smoothing horizon for the long-term successful-reply mean.'
    ),
    recentHalfLifeMs: field(
        'Recent delay half-life',
        20000,
        1000,
        3600000,
        'ms',
        'Learning',
        'Smoothing horizon for the recent successful-reply mean.'
    ),
    averageHalfLifeMs: field(
        'Healthy throughput half-life',
        60000,
        1000,
        3600000,
        'ms',
        'Learning',
        'Smoothing horizon for demonstrated healthy throughput.'
    ),
    learningWindows: field(
        'Learning warmup',
        4,
        1,
        100,
        'cohorts',
        'Learning',
        'Qualified cohorts before updating the healthy throughput reference.'
    ),
    activeSamplePercent: field(
        'Active sample qualification',
        75,
        1,
        100,
        '%',
        'Learning',
        'Minimum relative demonstrated throughput for learning an active sample.'
    ),
    restoredRatePercent: field(
        'Restored current allowance',
        98,
        1,
        100,
        '%',
        'Recovery',
        'Current allowance relative to the learned average for restored-capacity evidence.'
    ),
    restoredAppliedPercent: field(
        'Restored sampled allowance',
        95,
        1,
        100,
        '%',
        'Recovery',
        'Cohort allowance relative to the learned average for restoration.'
    ),
    restoredThroughputPercent: field(
        'Restored achieved throughput',
        90,
        1,
        100,
        '%',
        'Recovery',
        'Demonstrated throughput relative to the learned average for restoration.'
    ),
    recoveryMinimumWindows: field(
        'Minimum recovery interval',
        2,
        1,
        20,
        'windows',
        'Recovery',
        'Minimum number of observation windows between recovery decisions.'
    ),
    recoveryIntervalCapMs: field(
        'Recovery interval cap',
        10000,
        1000,
        300000,
        'ms',
        'Recovery',
        'Caps the learned-latency component of recovery spacing; fresh evidence is still required.'
    ),
    discoveryMinimumMs: field(
        'Minimum discovery interval',
        10000,
        1000,
        300000,
        'ms',
        'Discovery',
        'Minimum time between capacity discovery decisions.'
    ),
    discoveryLatencyMultiplier: field(
        'Discovery interval / reply time',
        2,
        0,
        10,
        '×',
        'Discovery',
        'Discovery also waits this multiple of the learned mean.'
    ),
    pressureSeconds: field(
        'Backlog normalization',
        2,
        0.1,
        60,
        'seconds',
        'Demand',
        'Waiting admissions divided by this many seconds of completed throughput.'
    ),
    discoveryMinimumPercent: field(
        'Minimum discovery step',
        1,
        0,
        100,
        '%',
        'Discovery',
        'Discovery step at low measured backlog pressure.'
    ),
    discoveryMaximumPercent: field(
        'Normal discovery ceiling',
        25,
        1,
        100,
        '%',
        'Discovery',
        'Maximum increase before stronger demand qualifies.'
    ),
    discoveryBoostPercent: field(
        'Strong-demand discovery ceiling',
        40,
        1,
        100,
        '%',
        'Discovery',
        'Maximum increase when sustained demand and utilization qualify.'
    ),
    demandUtilizationPercent: field(
        'Strong-demand utilization',
        85,
        1,
        100,
        '%',
        'Demand',
        'Actual sends must reach this fraction of current allowance.'
    ),
    demandWindows: field(
        'Strong-demand confirmation',
        2,
        1,
        30,
        'windows',
        'Demand',
        'Consecutive utilized windows with a non-shrinking admission backlog.'
    ),
    recoveryMinimumPercent: field(
        'Minimum recovery step',
        10,
        0,
        100,
        '%',
        'Recovery',
        'Increase toward previously demonstrated capacity at low backlog pressure.'
    ),
    recoveryMaximumPercent: field(
        'Maximum recovery step',
        40,
        1,
        100,
        '%',
        'Recovery',
        'Maximum recovery increase, still bounded by the learned reference.'
    ),
    latencyTolerancePercent: field(
        'Discovery latency tolerance',
        5,
        0,
        200,
        '%',
        'Delay',
        'Pause discovery when recent mean exceeds learned mean by this percentage.'
    ),
    latencyExponent: field(
        'Delay correction sensitivity',
        0.1,
        0,
        1,
        'exponent',
        'Delay',
        'Strength of the bounded delay correction. Zero disables this correction.'
    ),
    correctionMinimumPercent: field(
        'Minimum delay correction',
        90,
        10,
        100,
        '%',
        'Delay',
        'Lower bound for the learned/recent delay correction factor.'
    ),
    correctionMaximumPercent: field(
        'Maximum delay correction',
        110,
        100,
        200,
        '%',
        'Delay',
        'Upper bound for the delay correction factor.'
    ),
    delayReductionPercent: field(
        'Maximum delay-only reduction',
        2,
        0,
        25,
        '%',
        'Delay',
        'Maximum downward movement per delay decision, independent of failure backoff.'
    )
} as const;
export type AdaptiveTuning = { [K in keyof typeof tuningFields]: number } & {
    enabled: boolean;
    controller: 'operator' | 'capacitor';
    requiredReplyTypes: string[];
    requiredReplyEvents: string[];
};
type ReplyList = 'requiredReplyTypes' | 'requiredReplyEvents';
function replyList(key: ReplyList, input: unknown): string[] {
    if (!Array.isArray(input) || input.length > 64) throw new Error('Provide at most 64 entries per reply list');
    const names = new Set<string>();
    for (const name of input as unknown[]) {
        if (
            typeof name !== 'string' ||
            name.trim() !== name ||
            !name ||
            name.length > 128 ||
            Array.from(name).some(c => c.charCodeAt(0) < 32)
        )
            throw new Error('Reply rules must be nonempty names of at most 128 characters without surrounding spaces');
        if (key === 'requiredReplyTypes' && name === 'typing')
            throw new Error('Typing indicators cannot require replies');
        names.add(name);
    }
    return [...names];
}
export function tracksReplies(tuning: AdaptiveTuning): boolean {
    return !!(tuning.requiredReplyTypes?.length || tuning.requiredReplyEvents?.length);
}
export function requiresReply(tuning: AdaptiveTuning, activity: { type?: string; name?: string }): boolean {
    return (
        !!activity.type &&
        activity.type !== 'typing' &&
        (tuning.requiredReplyTypes.includes(activity.type) ||
            (activity.type === 'event' && !!activity.name && tuning.requiredReplyEvents.includes(activity.name)))
    );
}
export type TuningEnvelope = { revision: number; overrides: Partial<AdaptiveTuning> };
export const tuningDefaults = (config?: ConfigService): AdaptiveTuning =>
    ({
        ...Object.fromEntries(Object.entries(tuningFields).map(([key, spec]) => [key, spec.default])),
        requiredReplyTypes: replyList(
            'requiredReplyTypes',
            String(config?.get('BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES') ?? '')
                .split(',')
                .map(s => s.trim())
                .filter(Boolean)
        ),
        requiredReplyEvents: [] as string[],
        controller: config?.get('BOT_ADAPTIVE_STRATEGY') === 'capacitor' ? 'capacitor' : 'operator',
        enabled: String(config?.get('BOT_ADAPTIVE_ENABLED') ?? 'false') === 'true',
        minimumRate: Number(config?.get('BOT_ADAPTIVE_MIN_RATE') ?? 10),
        initialRate: Math.max(
            Number(config?.get('BOT_ADAPTIVE_MIN_RATE') ?? 10),
            Number(
                config?.get('BOT_ADAPTIVE_INITIAL_RATE') ??
                    (['operator', 'capacitor'].includes(config?.get('BOT_ADAPTIVE_STRATEGY') ?? 'operator') ? 20 : 10)
            )
        ),
        emergencyProtectionMs: Number(
            config?.get('BOT_ADAPTIVE_EMERGENCY_PROTECTION_MS') ?? tuningFields.emergencyProtectionMs.default
        ),
        replyTimeoutMs: Number(config?.get('BOT_ADAPTIVE_REPLY_TIMEOUT_MS') ?? tuningFields.replyTimeoutMs.default),
        maxPending: Number(config?.get('BOT_ADAPTIVE_MAX_PENDING') ?? 4096)
    }) as AdaptiveTuning;

export function validateTuning(value: unknown, defaults: AdaptiveTuning): Partial<AdaptiveTuning> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Settings must be an object');
    const result: Record<string, number | boolean | string | string[]> = {};
    for (const [key, input] of Object.entries(value as Record<string, unknown>)) {
        if (key === 'requiredReplyTypes' || key === 'requiredReplyEvents') {
            result[key] = replyList(key, input);
            continue;
        }
        if (key === 'controller') {
            if (input !== 'operator' && input !== 'capacitor') throw new Error('Invalid adaptive controller');
        } else if (key === 'enabled') {
            if (typeof input !== 'boolean') throw new Error('enabled must be a boolean');
        } else {
            if (!Object.hasOwn(tuningFields, key)) throw new Error(`Unknown setting: ${key}`);
            const spec = tuningFields[key as keyof typeof tuningFields];
            if (typeof input !== 'number' || !Number.isFinite(input) || input < spec.min || input > spec.max)
                throw new Error(`${spec.label} must be between ${spec.min} and ${spec.max}`);
            if (
                (key === 'capacitorFuseWindowSeconds' ||
                    ['ms', 'windows', 'cohorts', 'requests', 'replies', 'msg/s', 'failures'].includes(spec.unit)) &&
                !Number.isSafeInteger(input)
            )
                throw new Error(`${spec.label} must be a whole number`);
        }
        result[key] = input;
    }
    const merged = { ...defaults, ...result };
    if (merged.initialRate < merged.minimumRate)
        throw new Error('Cold-start allowance must be at least the minimum allowance');
    if (
        merged.discoveryMinimumPercent > merged.discoveryMaximumPercent ||
        merged.discoveryMaximumPercent > merged.discoveryBoostPercent
    )
        throw new Error('Discovery steps must satisfy minimum ≤ normal ceiling ≤ strong-demand ceiling');
    if (merged.recoveryMinimumPercent > merged.recoveryMaximumPercent)
        throw new Error('Recovery minimum must not exceed its maximum');
    if (merged.recentHalfLifeMs > merged.baselineHalfLifeMs)
        throw new Error('Recent delay half-life must not exceed learned delay half-life');
    return result;
}
