import { RedisCommands } from '../redis/redis-commands';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import Redis from 'ioredis';
import { activityStreamKey } from '../directline/conversation-stream.types';
import { ErrorBoundaryOptions, learnErrorBoundary } from './error-boundary-policy';
import { AdaptiveModel, initialModel, learnReplySurface, ReplyObservation, withMinimumRate } from './adaptive-policy';
import { guardReplyPressure, ReplyPressureObservation } from './reply-pressure-policy';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const integer = (config: ConfigService, name: string, fallback: number, min: number, max: number) => {
    const value = Number(config.get(name) ?? fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
    return value;
};
export interface AdaptiveDispatch {
    botConnectionId?: string;
    endpoint: string;
    conversationId: string;
    activity: { id?: string; type?: string };
}

/** Shared per-bot-connection learner. Existing Redis connections only; HTTP ACK
 * and Kafka completion never stand in for an actual bot reply. Opt-in until the
 * locally measured controller is reviewed for production. */
export class AdaptiveDelivery {
    readonly enabled: boolean;
    readonly strategy: 'errors' | 'latency';
    readonly errorOptions: ErrorBoundaryOptions;
    readonly guardEnabled: boolean;
    readonly slowReplyGraceMs: number;
    readonly capacityTtlMs: number;
    readonly initialRate: number;
    readonly minimumRate: number;
    readonly windowMs: number;
    readonly replyTimeoutMs: number;
    readonly maxPending: number;
    readonly retentionMs: number;
    private readonly root: string;
    private readonly summaries = new Map<string, AdaptiveModel>();
    private ticking = false;
    private registryOffset = 0;

    constructor(
        private readonly redis: Redis,
        config: ConfigService,
        prefix: string
    ) {
        this.enabled = String(config.get('BOT_ADAPTIVE_ENABLED') ?? 'false') === 'true';
        const strategy = String(config.get('BOT_ADAPTIVE_STRATEGY') ?? 'errors');
        if (strategy !== 'errors' && strategy !== 'latency') throw new Error('Invalid BOT_ADAPTIVE_STRATEGY');
        this.strategy = strategy;
        this.errorOptions = {
            growthPercent: integer(config, 'BOT_ADAPTIVE_GROWTH_PERCENT', 25, 1, 100),
            boundaryGrowthPercent: integer(config, 'BOT_ADAPTIVE_BOUNDARY_GROWTH_PERCENT', 5, 1, 100),
            backoffPercent: integer(config, 'BOT_ADAPTIVE_BACKOFF_PERCENT', 30, 1, 90),
            healthyWindows: integer(config, 'BOT_ADAPTIVE_HEALTHY_WINDOWS', 1, 1, 100),
            minReplies: integer(config, 'BOT_ADAPTIVE_MIN_REPLIES', 8, 1, 100000),
            settlingWindows: integer(config, 'BOT_ADAPTIVE_SETTLING_WINDOWS', 2, 0, 100)
        };
        const guard = String(config.get('BOT_ADAPTIVE_GUARD_ENABLED') ?? 'true');
        if (guard !== 'true' && guard !== 'false') throw new Error('Invalid BOT_ADAPTIVE_GUARD_ENABLED');
        this.guardEnabled = this.enabled && this.strategy === 'errors' && guard === 'true';
        this.slowReplyGraceMs = integer(config, 'BOT_ADAPTIVE_SLOW_REPLY_GRACE_MS', 15000, 1000, 300000);
        this.capacityTtlMs = integer(config, 'BOT_ADAPTIVE_CAPACITY_TTL_MS', 300000, 1000, 86400000);
        this.minimumRate = integer(config, 'BOT_ADAPTIVE_MIN_RATE', 10, 10, 100000);
        this.initialRate = Math.max(this.minimumRate, integer(config, 'BOT_ADAPTIVE_INITIAL_RATE', 10, 1, 100000));
        this.windowMs = integer(config, 'BOT_ADAPTIVE_WINDOW_MS', 2000, 100, 60000);
        this.replyTimeoutMs = integer(config, 'BOT_ADAPTIVE_REPLY_TIMEOUT_MS', 30000, 100, 300000);
        this.maxPending = integer(config, 'BOT_ADAPTIVE_MAX_PENDING', 4096, 1, 100000);
        this.retentionMs = integer(config, 'BOT_ADAPTIVE_RETENTION_SECONDS', 86400, 600, 2592000) * 1000;
        this.root = `${prefix}:adaptive:v1`;
    }

    key(data: Pick<AdaptiveDispatch, 'botConnectionId' | 'endpoint'>) {
        const endpoint = new URL(data.endpoint);
        endpoint.hash = '';
        // Endpoint changes start a new model; separate OBF connections do not
        // silently share a policy merely because they use the same endpoint.
        return `${this.root}:bot:${hash(`${data.botConnectionId || 'legacy'}\n${endpoint.href}`)}`;
    }
    private correlation(conversation: string) {
        return `${this.root}:conversation:${hash(conversation)}`;
    }
    private request(data: AdaptiveDispatch) {
        return `${this.key(data)}:request:${hash(data.activity.id!)}`;
    }

    async acquire(data: AdaptiveDispatch, retried = false, deadline = 0): Promise<number> {
        if (!this.enabled || data.activity.type === 'typing') return 0;
        if (!data.activity.id) throw new Error('Adaptive dispatch requires an activity id');
        const base = this.key(data);
        return Number(
            await RedisCommands.reserveAdaptive.execute(
                this.redis,
                `${base}:model`,
                `${base}:budget`,
                this.request(data),
                this.correlation(data.conversationId),
                activityStreamKey(data.conversationId),
                `${this.root}:registry`,
                `${base}:admission`,
                `${base}:admission-leases`,
                JSON.stringify(initialModel(this.initialRate, this.minimumRate)),
                base,
                this.windowMs,
                this.replyTimeoutMs,
                this.retentionMs,
                data.activity.id,
                this.maxPending,
                String(retried),
                this.strategy === 'errors' ? this.errorOptions.backoffPercent : 0,
                this.errorOptions.settlingWindows,
                deadline,
                2000, // Poll sleep is capped at 250 ms; a disappeared worker cannot strand the head.
                String(this.guardEnabled)
            )
        );
    }

    async observe(conversation: string, watermark: string | undefined, replyToId?: string) {
        if (!this.enabled || !watermark || !/^v2:\d+-\d+$/.test(watermark)) return;
        await RedisCommands.observeReply.execute(
            this.redis,
            this.correlation(conversation),
            replyToId || '',
            watermark.slice(3)
        );
    }

    async fail(data: AdaptiveDispatch, skipped = false) {
        if (!this.enabled || data.activity.type === 'typing') return;
        await RedisCommands.finishReply.execute(
            this.redis,
            this.request(data),
            `${this.key(data)}:admission`,
            `${this.key(data)}:admission-leases`,
            skipped ? 'skipped' : 'failed'
        );
    }

    /** Mature complete cohorts only: unfinished replies are neither successes nor
     * failures until their own deadline. CAS commits a learning step once across replicas. */
    async tick() {
        if (!this.enabled || this.ticking) return;
        this.ticking = true;
        try {
            const bases = await RedisCommands.scanConnections.execute(
                this.redis,
                `${this.root}:registry`,
                this.retentionMs,
                this.registryOffset
            );
            this.registryOffset += bases.length;
            for (const base of bases) {
                if (this.guardEnabled) await this.guardPressure(base);
                for (let iteration = 0; iteration < 4; iteration++) {
                    const result = await RedisCommands.readCohort.execute(
                        this.redis,
                        `${base}:model`,
                        `${base}:pending`,
                        `${base}:cohorts`,
                        `${base}:budget`,
                        this.windowMs,
                        String(this.guardEnabled),
                        this.retentionMs
                    );
                    if (!result.length) break;
                    const model = withMinimumRate(JSON.parse(result[0]) as AdaptiveModel, this.minimumRate);
                    this.summaries.set(base.slice(-16), model);
                    if (result.length < 3) {
                        // Repair persisted pre-upgrade allowances even without a completed cohort.
                        if (JSON.stringify(model) !== result[0])
                            await RedisCommands.commitModel.execute(
                                this.redis,
                                `${base}:model`,
                                result[0],
                                JSON.stringify(model),
                                this.retentionMs
                            );
                        break;
                    }
                    const observation = {
                        ...(JSON.parse(result[2]) as ReplyObservation),
                        observedWindow: Number(result[3])
                    };
                    const next =
                        this.strategy === 'errors'
                            ? learnErrorBoundary(
                                  this.guardEnabled ? model : { ...model, guard: undefined, recovery: undefined },
                                  observation,
                                  this.errorOptions
                              )
                            : learnReplySurface(model, observation);
                    const won = await RedisCommands.commitCohort.execute(
                        this.redis,
                        `${base}:model`,
                        result[1],
                        `${base}:cohorts`,
                        result[0],
                        result[2],
                        JSON.stringify(next),
                        this.retentionMs
                    );
                    if (won) this.summaries.set(base.slice(-16), next);
                }
            }
            while (this.summaries.size > 256) this.summaries.delete([...this.summaries.keys()][0]);
        } finally {
            this.ticking = false;
        }
    }
    private async guardPressure(base: string) {
        const result = await RedisCommands.readPressure.execute(
            this.redis,
            `${base}:model`,
            `${base}:pending`,
            `${base}:admission`,
            this.windowMs,
            this.replyTimeoutMs,
            base,
            this.slowReplyGraceMs
        );
        if (result.length !== 2) return;
        const model = withMinimumRate(JSON.parse(result[0]) as AdaptiveModel, this.minimumRate);
        const observation = JSON.parse(result[1]) as ReplyPressureObservation;
        const next = guardReplyPressure(model, observation, {
            ...this.errorOptions,
            capacityTtlMs: this.capacityTtlMs
        });
        const won = await RedisCommands.commitModel.execute(
            this.redis,
            `${base}:model`,
            result[0],
            JSON.stringify(next),
            this.retentionMs
        );
        if (won) this.summaries.set(base.slice(-16), next);
    }
    snapshot() {
        return [...this.summaries].slice(-16).map(([connection, m]) => ({
            connection,
            strategy: this.strategy,
            guardEnabled: this.guardEnabled,
            replyPressure: m.guard,
            recovery: m.recovery,
            cooldownUntil: m.errorProbe?.cooldownUntil,
            retreats: m.errorProbe?.retreats || 0,
            rate: m.rate,
            minimumRate: this.minimumRate,
            operatingRate: m.operatingRate,
            surfacePrediction: m.surfacePrediction,
            baselineMs: m.baselineMs,
            replyMs: m.previousReplyMs,
            updates: m.updates,
            successes: m.successes,
            failures: m.failures,
            skipped: m.skipped,
            cells: Object.keys(m.cells).length,
            reason: m.reason,
            lastHealthyRate: this.strategy === 'errors' ? m.errorProbe?.healthyRate : m.probe?.healthyRate,
            lastHealthyReplyMs: this.strategy === 'errors' ? m.errorProbe?.healthyReplyMs : m.probe?.healthyReplyMs
        }));
    }
}
