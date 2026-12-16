import { advanceCapacitor, CapacitorSignals } from './capacitor-policy';
import { RedisCommands } from '../redis/redis-commands';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import Redis from 'ioredis';
import { activityStreamKey } from '../directline/conversation-stream.types';
import { ErrorBoundaryOptions, learnErrorBoundary } from './error-boundary-policy';
import { AdaptiveModel, initialModel, learnReplySurface, ReplyObservation, withMinimumRate } from './adaptive-policy';
import { guardReplyPressure, ReplyPressureObservation } from './reply-pressure-policy';
import { initialEquilibrium, learnEquilibrium, paceEquilibrium, upgradeEquilibrium } from './equilibrium-policy';
import { initialOperator, operate, operatorEmergency } from './operator-policy';
import {
    AdaptiveTuning,
    TuningEnvelope,
    tuningDefaults,
    tuningFields,
    validateTuning,
    requiresReply,
    tracksReplies
} from './adaptive-tuning';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const integer = (config: ConfigService, name: string, fallback: number, min: number, max: number) => {
    const value = Number(config.get(name) ?? fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
    return value;
};
// A permit belongs to one POST attempt. Generation is captured at admission, never at ACK time.
export interface FusePermit {
    base?: string;
    generation?: string;
    ackRequest?: string;
    threshold?: number;
    windowMs?: number;
}
export interface AdaptiveDispatch {
    botConnectionId?: string;
    endpoint: string;
    conversationId: string;
    activity: { id?: string; type?: string; name?: string };
}

/** Shared per-bot-connection learner. Existing Redis connections only; HTTP ACK
 * and Kafka completion never stand in for an actual bot reply. */
export class AdaptiveDelivery {
    readonly enabled: boolean;
    readonly equilibriumEnabled: boolean;
    readonly strategy: 'capacitor' | 'operator' | 'equilibrium' | 'errors' | 'latency';
    readonly operatorEnabled: boolean;
    readonly liveSettingsEnabled: boolean;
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
    private readonly upgraded = new Set<string>();
    private readonly defaults: AdaptiveTuning;
    private readonly settingsCache = new Map<
        string,
        { until: number; value: Promise<{ revision: number; values: AdaptiveTuning }> }
    >();

    constructor(
        private readonly redis: Redis,
        config: ConfigService,
        prefix: string
    ) {
        this.enabled = String(config.get('BOT_ADAPTIVE_ENABLED') ?? 'false') === 'true';
        const strategy = String(config.get('BOT_ADAPTIVE_STRATEGY') ?? 'operator');
        if (!['capacitor', 'operator', 'equilibrium', 'errors', 'latency'].includes(strategy))
            throw new Error('Invalid BOT_ADAPTIVE_STRATEGY');
        this.strategy = strategy as typeof this.strategy;
        this.equilibriumEnabled = strategy === 'equilibrium';
        this.operatorEnabled = strategy === 'operator' || strategy === 'capacitor';
        this.liveSettingsEnabled = this.operatorEnabled || this.equilibriumEnabled;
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
        this.guardEnabled =
            this.enabled &&
            (this.operatorEnabled || this.equilibriumEnabled || (this.strategy === 'errors' && guard === 'true'));
        this.slowReplyGraceMs = integer(config, 'BOT_ADAPTIVE_SLOW_REPLY_GRACE_MS', 15000, 1000, 300000);
        this.capacityTtlMs = integer(config, 'BOT_ADAPTIVE_CAPACITY_TTL_MS', 300000, 1000, 86400000);
        this.minimumRate = integer(config, 'BOT_ADAPTIVE_MIN_RATE', 10, 10, 100000);
        this.initialRate = Math.max(
            this.minimumRate,
            integer(config, 'BOT_ADAPTIVE_INITIAL_RATE', this.operatorEnabled ? 20 : 10, 1, 100000)
        );
        this.windowMs = integer(config, 'BOT_ADAPTIVE_WINDOW_MS', 2000, 100, 60000);
        this.replyTimeoutMs = integer(
            config,
            'BOT_ADAPTIVE_REPLY_TIMEOUT_MS',
            tuningFields.replyTimeoutMs.default,
            100,
            300000
        );
        this.maxPending = integer(config, 'BOT_ADAPTIVE_MAX_PENDING', 4096, 1, 100000);
        this.retentionMs = integer(config, 'BOT_ADAPTIVE_RETENTION_SECONDS', 86400, 600, 2592000) * 1000;
        this.root = `${prefix}:adaptive:v1`;
        this.defaults = tuningDefaults(config);
        const protection = this.defaults.emergencyProtectionMs;
        if (!Number.isSafeInteger(protection) || protection < 1000 || protection > 86400000)
            throw new Error('Invalid BOT_ADAPTIVE_EMERGENCY_PROTECTION_MS');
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
    get admissionChannel() {
        return this.root + ':registry:wake';
    }
    request(data: AdaptiveDispatch) {
        return `${this.key(data)}:request:${hash(data.activity.id!)}`;
    }

    private settings(base: string) {
        const cached = this.settingsCache.get(base);
        if (cached && cached.until > Date.now()) return cached.value;
        const value = this.redis
            .get(`${base}:settings`)
            .then(raw => {
                const envelope = raw ? (JSON.parse(raw) as TuningEnvelope) : { revision: 0, overrides: {} };
                return {
                    revision: envelope.revision,
                    values: { ...this.defaults, ...validateTuning(envelope.overrides, this.defaults) }
                };
            })
            .catch(error => {
                this.settingsCache.delete(base);
                throw error;
            });
        if (this.settingsCache.size >= 1024) {
            const oldest = this.settingsCache.keys().next();
            if (!oldest.done) this.settingsCache.delete(oldest.value);
        }
        this.settingsCache.set(base, { until: Date.now() + 1000, value });
        return value;
    }
    private model(raw: string, settings: { revision: number; values: AdaptiveTuning }) {
        const previous = JSON.parse(raw) as AdaptiveModel;
        if ((previous.settingsRevision ?? 0) > settings.revision && previous.tuning) {
            settings = { revision: previous.settingsRevision!, values: previous.tuning };
        }
        const model = withMinimumRate(previous, settings.values.minimumRate);
        model.tuning = settings.values;

        model.settingsRevision = settings.revision;
        if (this.operatorEnabled) {
            // Untagged 2.2.1 state belongs to Empirical. Keep shared traffic counters
            // and in-flight work, but never borrow the other policy's learned limits.
            if (model.operator && (previous.tuning?.controller ?? 'operator') !== settings.values.controller) {
                const restored = model.alternateOperator ?? initialOperator(settings.values.initialRate);
                model.alternateOperator = model.operator;
                model.operator = restored;
                model.reason = restored.reason;
            }
            // Never promote historical unverified allowance into successful-batch evidence.
            model.operator ??= initialOperator(settings.values.initialRate);
            model.operator.rate = Math.max(settings.values.minimumRate, model.operator.rate);
            model.rate = model.operator.rate;
            delete model.equilibrium;
            delete model.guard;
            delete model.recovery;
            delete model.errorProbe;
            return model;
        }
        delete model.operator;
        if (this.equilibriumEnabled) return upgradeEquilibrium(model);
        if (model.equilibrium) {
            // An explicit legacy strategy is also a whole-fleet policy switch.
            // Keep historical learning, but do not continue the replacement policy.
            delete model.equilibrium;
        }
        return model;
    }

    async tuningFor(data: Pick<AdaptiveDispatch, 'botConnectionId' | 'endpoint'>): Promise<AdaptiveTuning> {
        return this.liveSettingsEnabled ? (await this.settings(this.key(data))).values : this.defaults;
    }

    async enabledFor(data: Pick<AdaptiveDispatch, 'botConnectionId' | 'endpoint'>): Promise<boolean> {
        return this.liveSettingsEnabled ? (await this.settings(this.key(data))).values.enabled : this.enabled;
    }

    private async upgradeBeforeAdmission(base: string, settings: { revision: number; values: AdaptiveTuning }) {
        const version = `${base}:${settings.revision}`;
        if (this.upgraded.has(version)) return;
        for (let attempt = 0; attempt < 8; attempt++) {
            const raw = await this.redis.get(`${base}:model`);
            if (
                !raw ||
                JSON.stringify(this.model(raw, settings)) === raw ||
                (await RedisCommands.commitModel.execute(
                    this.redis,
                    `${base}:model`,
                    raw,
                    JSON.stringify(this.model(raw, settings)),
                    this.retentionMs
                ))
            ) {
                if (this.upgraded.size >= 1024) this.upgraded.clear();
                this.upgraded.add(version);
                return;
            }
        }
        throw new Error('Adaptive model upgrade contention; retry admission');
    }

    async acquire(data: AdaptiveDispatch, retried = false, deadline = 0, permit?: FusePermit): Promise<number> {
        if (data.activity.type === 'typing') return 0;
        const base = this.key(data);
        const settings = await this.settings(base);
        const tuning = this.liveSettingsEnabled ? settings.values : this.defaults;
        if (!tuning.enabled) {
            if (data.activity.id) await this.fail(data, true);
            if (!this.liveSettingsEnabled) return 0;
            // Fixed mode is a shared per-connection token bucket, never an uncapped bypass.
            // Existing endpoint cooldowns and optional deployment caps are applied by the worker.
            return Number(
                await RedisCommands.reserveEndpoint.execute(this.redis, `${base}:fixed-budget`, tuning.fixedRate, 1)
            );
        }
        if (!data.activity.id) throw new Error('Adaptive dispatch requires an activity id');
        await this.upgradeBeforeAdmission(base, settings);
        const expectReply = requiresReply(tuning, data.activity);
        const requestKey = this.request(data);
        const result = await RedisCommands.reserveAdaptive.execute(
            this.redis,
            `${base}:model`,
            `${base}:budget`,
            requestKey,
            this.correlation(data.conversationId),
            activityStreamKey(data.conversationId),
            `${this.root}:registry`,
            `${base}:admission`,
            `${base}:admission-leases`,
            JSON.stringify({
                ...initialModel(tuning.initialRate, tuning.minimumRate),
                tuning,
                settingsRevision: settings.revision,
                ...(this.operatorEnabled ? { operator: initialOperator(tuning.initialRate) } : {}),
                ...(this.equilibriumEnabled ? { equilibrium: initialEquilibrium(tuning.initialRate) } : {})
            }),
            base,
            this.windowMs,
            tuning.replyTimeoutMs,
            this.retentionMs,
            data.activity.id,
            tuning.maxPending,
            String(retried),
            this.strategy === 'errors' ? this.errorOptions.backoffPercent : 0,
            this.errorOptions.settlingWindows,
            deadline,
            2000, // Poll sleep is capped at 250 ms; a disappeared worker cannot strand the head.
            String(this.guardEnabled || this.liveSettingsEnabled),
            this.operatorEnabled && tuning.controller === 'capacitor' ? '1' : '0',
            expectReply ? 'required' : 'optional'
        );
        if (result === -2) {
            // A peer already installed a different controller. Never send on a stale permit.
            this.settingsCache.delete(base);
            return 1;
        }
        if (!expectReply && permit && (Array.isArray(result) ? result[0] : result) === 0)
            permit.ackRequest = requestKey;
        if (Array.isArray(result)) {
            if (permit) {
                permit.base = base;
                permit.generation = result[1];
                permit.threshold = tuning.capacitorFuseThreshold;
                permit.windowMs = tuning.capacitorFuseWindowSeconds * 1000;
            }
            return result[0];
        }
        return Number(result);
    }

    async observe(conversation: string, watermark: string | undefined, replyToId?: string) {
        if (!watermark || !/^v2:\d+-\d+$/.test(watermark)) return;
        await RedisCommands.observeReply.execute(
            this.redis,
            this.correlation(conversation),
            replyToId || '',
            watermark.slice(3)
        );
    }

    async fail(data: AdaptiveDispatch, skipped = false, transport = false) {
        if (data.activity.type === 'typing') return;
        await RedisCommands.finishReply.execute(
            this.redis,
            this.request(data),
            `${this.key(data)}:admission`,
            `${this.key(data)}:admission-leases`,
            skipped ? 'skipped' : this.operatorEnabled ? (transport ? 'transport' : 'application') : 'failed',
            this.operatorEnabled ? this.admissionChannel : ''
        );
    }

    async failFastOutage(data: AdaptiveDispatch): Promise<boolean> {
        if (!this.equilibriumEnabled) return false;
        if (!(await this.settings(this.key(data))).values.enabled) return false;
        const raw = await this.redis.get(`${this.key(data)}:model`);
        return !!raw && (JSON.parse(raw) as AdaptiveModel).equilibrium?.mode === 'outage';
    }

    /** Mature complete cohorts only: unfinished replies are neither successes nor
     * failures until their own deadline. CAS commits a learning step once across replicas. */
    async tick() {
        if (this.ticking) return;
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
                const settings = await this.settings(base);
                if (!this.operatorEnabled && (this.guardEnabled || this.equilibriumEnabled))
                    await this.guardPressure(base, settings);
                for (let iteration = 0; iteration < 4; iteration++) {
                    const result = await RedisCommands.readCohort.execute(
                        this.redis,
                        `${base}:model`,
                        `${base}:pending`,
                        `${base}:cohorts`,
                        `${base}:budget`,
                        this.windowMs,
                        String(this.guardEnabled || this.liveSettingsEnabled),
                        this.retentionMs
                    );
                    if (!result.length) break;
                    const model = this.model(result[0], settings);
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
                    const next = model.operator
                        ? this.learnOperatorCohort(model, observation)
                        : model.equilibrium
                          ? learnEquilibrium(model, observation)
                          : this.strategy === 'errors'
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
                if (this.operatorEnabled) await this.tickOperator(base, settings);
            }
            while (this.summaries.size > 256) this.summaries.delete([...this.summaries.keys()][0]);
        } finally {
            this.ticking = false;
        }
    }
    private learnOperatorCohort(model: AdaptiveModel, o: ReplyObservation): AdaptiveModel {
        const next = { ...model, operator: { ...model.operator! } };
        next.successes += o.ok;
        next.failures += o.failed;
        next.skipped += o.skipped;
        next.updates++;
        // Late replies still count in totals. Only the matching policy can learn their rate.
        if (
            !model.tuning ||
            !tracksReplies(model.tuning) ||
            !!o.capacitor !== (model.tuning.controller === 'capacitor')
        )
            return next;
        next.lastWindow = o.window;
        if (o.ok) next.previousReplyMs = o.latencySum / o.ok;
        if (o.sent > 0 && o.ok === o.sent && !o.failed && !o.skipped) {
            const rate = Math.min(o.allowanceSum / o.sent, (o.sent * 1000) / o.windowMs);
            next.operator.knownSafeRate = Math.max(next.operator.knownSafeRate, rate);
        }
        return next;
    }
    private async tickOperator(base: string, settings: { revision: number; values: AdaptiveTuning }) {
        for (let attempt = 0; attempt < 4; attempt++) {
            const result = await RedisCommands.readOperator.execute(this.redis, `${base}:model`, base);
            if (result.length !== 2) return;
            const model = this.model(result[0], settings);
            const o = JSON.parse(result[1]) as CapacitorSignals;
            const prior = model.operator!;
            const ackOnly = !tracksReplies(model.tuning!);
            if (prior.lastTickAt !== null && o.now - prior.lastTickAt < 1000) return;
            if (model.tuning!.controller === 'capacitor' && model.tuning!.enabled) {
                const release = advanceCapacitor(model, o);
                if (
                    await RedisCommands.commitModel.execute(
                        this.redis,
                        base + ':model',
                        result[0],
                        JSON.stringify(model),
                        this.retentionMs,
                        base + ':fuse',
                        o.trip ?? '',
                        o.last ?? 0,
                        release ? (ackOnly ? 'ack' : '1') : '0'
                    )
                ) {
                    this.summaries.set(base.slice(-16), model);
                    return;
                }
                continue;
            }
            // No catch-up leap after an idle process or restart. One measured second per decision.
            const previous = {
                ...prior,
                lastTickAt: prior.lastTickAt === null ? o.now : Math.max(prior.lastTickAt, o.now - 1000)
            };
            const next = model.tuning!.enabled
                ? operate(
                      previous,
                      {
                          now: o.now,
                          demand: o.demand,
                          waiting: o.waiting,
                          httpErrors: Math.max(0, o.http - (prior.seenHttp ?? 0)),
                          missingTimeouts: ackOnly ? 0 : Math.max(0, o.missing - (prior.seenMissing ?? 0)),
                          confirmedSafeRate: prior.knownSafeRate,
                          postCutReplies:
                              (ackOnly ? (o.latestAckStarted ?? 0) : o.latestReplyStarted) >
                              (prior.emergencyCutAt ?? o.now)
                                  ? 1
                                  : 0
                      },
                      operatorEmergency,
                      model.minimumRate,
                      model.tuning!.emergencyProtectionMs
                  )
                : { ...previous, lastTickAt: o.now };
            next.seenHttp = o.http;
            next.seenMissing = o.missing;
            next.demand = o.demand;
            next.waiting = o.waiting;
            model.operator = next;
            model.rate = next.rate;
            model.reason = next.reason;
            if (
                await RedisCommands.commitModel.execute(
                    this.redis,
                    `${base}:model`,
                    result[0],
                    JSON.stringify(model),
                    this.retentionMs
                )
            ) {
                this.summaries.set(base.slice(-16), model);
                return;
            }
        }
    }
    private async guardPressure(base: string, settings: { revision: number; values: AdaptiveTuning }) {
        const result = await RedisCommands.readPressure.execute(
            this.redis,
            `${base}:model`,
            `${base}:pending`,
            `${base}:admission`,
            this.windowMs,
            settings.values.replyTimeoutMs,
            base,
            this.slowReplyGraceMs
        );
        if (result.length !== 2) return;
        const model = this.model(result[0], settings);
        const observation = JSON.parse(result[1]) as ReplyPressureObservation;
        const next = model.equilibrium
            ? paceEquilibrium(model, observation)
            : guardReplyPressure(model, observation, {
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
            equilibrium: m.equilibrium,
            operator: m.operator,
            capacitor:
                m.tuning?.enabled && m.tuning.controller === 'capacitor' && m.capacitor
                    ? {
                          fused: !!m.capacitor.trip,
                          fuseFailures: m.capacitor.fuseFailures,
                          fuseThreshold: m.tuning.capacitorFuseThreshold,
                          fuseWindowSeconds: m.tuning.capacitorFuseWindowSeconds,
                          filtered: m.capacitor.filtered,
                          limit: m.capacitor.guard?.limit,
                          stage: m.reason
                      }
                    : undefined,
            settingsRevision: m.settingsRevision ?? 0,
            strategy: this.operatorEnabled ? (m.tuning?.enabled ? m.tuning.controller : 'fixed') : this.strategy,
            adaptiveEnabled: this.liveSettingsEnabled ? (m.tuning?.enabled ?? this.enabled) : this.enabled,
            guardEnabled: this.liveSettingsEnabled ? (m.tuning?.enabled ?? this.enabled) : this.guardEnabled,
            replyPressure: m.guard,
            recovery: m.recovery,
            cooldownUntil: m.errorProbe?.cooldownUntil,
            retreats: m.errorProbe?.retreats || 0,
            rate: m.rate,
            minimumRate: m.minimumRate ?? this.minimumRate,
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
            lastHealthyRate:
                m.operator?.knownSafeRate ??
                m.equilibrium?.healthyRate ??
                (this.strategy === 'errors' ? m.errorProbe?.healthyRate : m.probe?.healthyRate),
            lastHealthyReplyMs: this.strategy === 'errors' ? m.errorProbe?.healthyReplyMs : m.probe?.healthyReplyMs
        }));
    }
}
