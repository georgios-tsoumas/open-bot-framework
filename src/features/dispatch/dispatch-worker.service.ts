import { AdmissionWakeups } from './admission-wakeups';
import type { FusePermit } from './adaptive-delivery';
import { isOperatorTransportFailure, countsTowardFuse } from './operator-signals';
import { RedisCommands } from '../redis/redis-commands';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { Consumer, EachBatchPayload } from 'kafkajs';
import { randomUUID } from 'crypto';
import axios from 'axios';
import { ActivityStoreService } from '../directline/activity-store.service';
import { DispatchRecord, DispatchService, DeliveryState } from './dispatch.service';
import { positiveInteger } from '../directline/socket-limits';
import { conversationChannel } from '../directline/conversation-stream.types';
import { ConversationScheduler } from './conversation-scheduler';
import { DispatchHealthService } from './dispatch-health.service';
import { EndpointDispatchLimiter } from './endpoint-dispatch-limiter';
import { BotDeliveryRetry } from './bot-delivery-retry';
import { isQueueBudgetTimeout } from './queue-budget-timeout';
import { ElasticWorkers } from './elastic-workers';
import { monitorEventLoopDelay, performance } from 'perf_hooks';
import apm from '../../apm';

interface PartitionProgress {
    entries: Array<{ offset: string; done: boolean }>;
    commit: Promise<void>;
}
/** What is known about a failed delivery when it is reported. */
interface DeliveryFailure {
    err?: unknown;
    status?: number;
    attempts?: number;
    detail?: string;
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

@Injectable()
export class DispatchWorkerService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(DispatchWorkerService.name);
    private readonly consumer: Consumer;
    private readonly scheduler: ConversationScheduler;
    private readonly progress = new Map<number, PartitionProgress>();
    private running = false;
    private commitRetry?: NodeJS.Timeout;
    private consumerFailure?: Error;
    private activeBotRequests = 0;
    private readonly limiter: EndpointDispatchLimiter;
    private rateLimitedTasks = 0;
    private overloadResponses = 0;
    private retryAttempts = 0;
    private retryingTasks = 0;
    private readonly retry: BotDeliveryRetry;
    private admission?: AdmissionWakeups;
    private readonly elastic?: ElasticWorkers;
    private readonly loop = monitorEventLoopDelay({ resolution: 20 });
    private readonly workerRssLimit: number;
    private controlTimer?: NodeJS.Timeout;
    private busyStamp = performance.now();
    private busyIntegral = 0;
    private sampleStamp = performance.now();
    private lastCpu = process.cpuUsage();

    private accountHttp() {
        const now = performance.now();
        this.busyIntegral += (now - this.busyStamp) * this.activeBotRequests;
        this.busyStamp = now;
    }

    private controlWorkers() {
        this.accountHttp();
        const now = performance.now(),
            elapsed = Math.max(1, now - this.sampleStamp);
        const cpu = process.cpuUsage(this.lastCpu);
        this.lastCpu = process.cpuUsage();
        if (this.elastic) {
            const state = this.scheduler.snapshot();
            const pressure =
                this.loop.percentile(95) / 1e6 > 50 ||
                process.memoryUsage().rss > this.workerRssLimit ||
                (cpu.user + cpu.system) / (elapsed * 1000) > 0.85;
            this.scheduler.resize(
                this.elastic.update(state.concurrency, state.queuedTasks, this.busyIntegral / elapsed, pressure)
            );
        }
        this.busyIntegral = 0;
        this.sampleStamp = now;
        this.loop.reset();
        void this.dispatch.adaptive
            .tick()
            .catch((err: unknown) => this.logger.warn({ err }, 'Adaptive delivery observations unavailable'));
    }

    constructor(
        private readonly dispatch: DispatchService,
        private readonly store: ActivityStoreService,
        @Optional() private readonly health?: DispatchHealthService
    ) {
        this.retry = new BotDeliveryRetry(dispatch.config);
        this.limiter = new EndpointDispatchLimiter(dispatch.redis, dispatch.config, dispatch.prefix);
        const concurrency = positiveInteger(dispatch.config, 'DISPATCH_CONCURRENCY', 256);
        const elasticEnabled = String(dispatch.config.get('DISPATCH_ELASTIC_ENABLED') ?? 'false') === 'true';
        const maximum = elasticEnabled
            ? positiveInteger(dispatch.config, 'DISPATCH_MAX_CONCURRENCY', Math.max(concurrency, 64))
            : concurrency;
        if (elasticEnabled) this.elastic = new ElasticWorkers(concurrency, maximum);
        this.workerRssLimit = positiveInteger(dispatch.config, 'DISPATCH_WORKER_RSS_LIMIT_MB', 256) * 1024 * 1024;
        this.scheduler = new ConversationScheduler(
            concurrency,
            Math.max(maximum, positiveInteger(dispatch.config, 'DISPATCH_BUFFER_SIZE', 1024))
        );
        if (this.health)
            this.health.workerLoad = () => ({
                ...this.scheduler.snapshot(),
                activeBotRequests: this.activeBotRequests,
                rateLimitedTasks: this.rateLimitedTasks,
                endpointRatePerSecond: this.dispatch.adaptive.enabled ? 0 : this.limiter.rate,
                endpointBurst: this.dispatch.adaptive.enabled ? 1 : this.limiter.burst,
                overloadResponses: this.overloadResponses,
                retryAttempts: this.retryAttempts,
                retryingTasks: this.retryingTasks,
                adaptiveEnabled: this.dispatch.adaptive.enabled,
                adaptiveConnections: this.dispatch.adaptive.snapshot(),
                minimumConcurrency: concurrency,
                maximumConcurrency: maximum,
                capacityLimited: this.elastic?.capacityLimited || false
            });
        this.consumer = dispatch.kafka.consumer({
            groupId: dispatch.groupId,
            allowAutoTopicCreation: false,
            sessionTimeout: positiveInteger(dispatch.config, 'KAFKA_SESSION_TIMEOUT_MS', 10000),
            heartbeatInterval: 1000,
            rebalanceTimeout: 30000,
            maxWaitTimeInMs: positiveInteger(dispatch.config, 'KAFKA_FETCH_WAIT_MS', 1000),
            maxBytesPerPartition: 1024 * 1024,
            maxBytes: 8 * 1024 * 1024,
            retry: { retries: 5, initialRetryTime: 100, maxRetryTime: 2000 }
        });
    }

    async onModuleInit() {
        this.running = true;
        if (this.health) this.health.consumer = false;
        // A new assignment invalidates queued work from the previous generation. In-flight HTTP
        // calls retain their Redis conversation owner until they finish or the bounded lease expires.
        this.consumer.on(this.consumer.events.GROUP_JOIN, () => {
            this.progress.clear();
            this.consumerFailure = undefined;
            if (this.health) this.health.consumer = true;
        });
        this.consumer.on(this.consumer.events.CRASH, event => {
            this.consumerFailure = event.payload.error;
            if (this.health) this.health.consumer = false;
            this.progress.clear();
            this.logger.error(
                {
                    err: event.payload.error,
                    'event.action': 'kafka_consumer_crash',
                    obf: { group: event.payload.groupId, restart: event.payload.restart }
                },
                'Kafka dispatch consumer crashed'
            );
            apm.captureError(event.payload.error, { custom: { group: event.payload.groupId } });
        });
        if (this.dispatch.adaptive.operatorEnabled && this.dispatch.subscriber) {
            this.admission = new AdmissionWakeups(this.dispatch.subscriber, this.dispatch.adaptive.admissionChannel);
            await this.admission.start();
        }
        await this.consumer.connect();
        await this.consumer.subscribe({ topics: [this.dispatch.topic], fromBeginning: true });
        await this.consumer.run({
            autoCommit: false,
            eachBatchAutoResolve: false,
            partitionsConsumedConcurrently: Math.min(this.dispatch.partitions, 32),
            eachBatch: payload => this.acceptBatch(payload)
        });
        this.commitRetry = setInterval(() => {
            for (const [partition, state] of this.progress)
                if (state.entries[0]?.done) this.commitCompleted(partition, state);
        }, 1000);
        this.commitRetry.unref();
        if (this.elastic || this.dispatch.adaptive.enabled || this.dispatch.adaptive.liveSettingsEnabled) {
            this.loop.enable();
            this.controlTimer = setInterval(() => this.controlWorkers(), 1000);
            this.controlTimer.unref();
        }
    }

    private async acceptBatch(payload: EachBatchPayload) {
        const { batch } = payload;
        const resolveOffset = (offset: string) => payload.resolveOffset(offset);
        const heartbeat = () => payload.heartbeat();
        const isRunning = () => payload.isRunning();
        const isStale = () => payload.isStale();
        let progress = this.progress.get(batch.partition);
        if (!progress) {
            progress = { entries: [], commit: Promise.resolve() };
            this.progress.set(batch.partition, progress);
        }
        const state = progress;
        const valid = () => this.running && isRunning() && !isStale() && this.progress.get(batch.partition) === state;
        let heartbeatError: Error | undefined;
        const timer = setInterval(() => {
            void heartbeat().catch((error: unknown) => {
                heartbeatError = error instanceof Error ? error : new Error('Kafka heartbeat failed');
            });
        }, 1000);
        try {
            for (const message of batch.messages) {
                while (state.entries.length >= this.scheduler.maxPending && valid()) {
                    if (heartbeatError) throw heartbeatError;
                    await sleep(20);
                }
                const releaseCapacity = await this.scheduler.capacity();
                try {
                    if (!valid()) return;
                    if (heartbeatError) throw heartbeatError;
                    if (!message.value) throw this.invalidRecord(batch.partition, message.offset, 'Empty');
                    const record = JSON.parse(message.value.toString()) as DispatchRecord;
                    if (
                        !record.jobId ||
                        !record.data?.activity?.id ||
                        !record.data.conversationId ||
                        message.key?.toString() !== record.data.conversationId
                    )
                        throw this.invalidRecord(batch.partition, message.offset, 'Invalid');
                    const entry = { offset: message.offset, done: false };
                    state.entries.push(entry);
                    // Advance fetch position, not the committed recovery offset. Completion advances
                    // only the contiguous completed prefix, so fast sessions cannot skip a slow record.
                    resolveOffset(message.offset);
                    const traceparent = message.headers?.traceparent;
                    void this.scheduler
                        .submit(record.data.conversationId, () =>
                            this.deliver(record, valid, Array.isArray(traceparent) ? traceparent[0] : traceparent)
                        )
                        .then(done => {
                            if (done && valid()) {
                                entry.done = true;
                                this.commitCompleted(batch.partition, state);
                            }
                        })
                        .catch((err: unknown) => {
                            // The offset stays uncommitted, so the record replays after a rebalance or restart.
                            this.logger.error(
                                { err, 'event.action': 'bot_delivery', obf: this.ids(record) },
                                'Dispatch scheduling failed'
                            );
                            apm.captureError(err instanceof Error ? err : new Error('Dispatch scheduling failed'), {
                                custom: this.ids(record)
                            });
                        });
                } finally {
                    releaseCapacity();
                }
            }
            await heartbeat();
        } finally {
            clearInterval(timer);
        }
    }

    private commitCompleted(partition: number, state: PartitionProgress) {
        state.commit = state.commit.then(async () => {
            if (!this.running || this.progress.get(partition) !== state) return;
            let count = 0;
            while (count < state.entries.length && state.entries[count].done) count++;
            if (!count) return;
            const offset = (BigInt(state.entries[count - 1].offset) + 1n).toString();
            try {
                await this.consumer.commitOffsets([{ topic: this.dispatch.topic, partition, offset }]);
                state.entries.splice(0, count);
            } catch (err: unknown) {
                // Leave entries in place. A later completion retries; restart replays safely.
                this.logger.warn({ err, obf: { partition, offset } }, 'Kafka completion offset not committed');
            }
        });
    }

    /** Identifiers that tie a log line or APM error to one activity. */
    private ids(record: DispatchRecord) {
        return {
            conversation_id: record.data.conversationId,
            activity_id: record.data.activity.id,
            job_id: record.jobId
        };
    }

    /** A record that cannot be parsed stops its partition: KafkaJS retries the batch until it is fixed. */
    private invalidRecord(partition: number, offset: string, kind: 'Empty' | 'Invalid'): Error {
        const err = new Error(kind === 'Empty' ? 'Empty Kafka dispatch record' : 'Invalid Kafka dispatch envelope');
        this.logger.error(
            { err, 'event.action': 'kafka_invalid_record', obf: { partition, offset } },
            `${err.message}; the partition is blocked at this offset`
        );
        apm.captureError(err, { custom: { partition, offset } });
        return err;
    }

    /**
     * Deliver one record inside its own APM transaction. The transaction continues the trace of the
     * webchat POST (the agent carries `traceparent` in the Kafka headers), so the POST, the bot call
     * and their logs and errors are one trace in Kibana.
     */
    private async deliver(record: DispatchRecord, valid: () => boolean, traceparent?: Buffer | string) {
        const transaction = apm.startTransaction('Bot delivery', 'messaging', { childOf: traceparent?.toString() });
        let warned = false;
        try {
            while (valid()) {
                try {
                    return await this.process(record, valid);
                } catch (err: unknown) {
                    // Redis is unavailable or the conversation lease moved. Say so once per record;
                    // the loop retries every 200 ms and would otherwise flood the log during an outage.
                    const fields = { err, 'event.action': 'bot_delivery', obf: this.ids(record) };
                    const message = 'Dispatch receipt unavailable; retaining Kafka offset for retry';
                    if (warned) this.logger.debug(fields, message);
                    else this.logger.warn(fields, message);
                    warned = true;
                    await sleep(200);
                }
            }
            return false;
        } finally {
            transaction.end();
        }
    }

    private async process(record: DispatchRecord, valid: () => boolean): Promise<boolean> {
        const { data, jobId } = record;
        const deadline = Math.min(data.deadline ?? Infinity, data.queuedAt + this.dispatch.maxAgeMs);
        const redis = this.dispatch.redis;
        const attemptKey = this.dispatch.attemptKey(jobId);
        const ownerKey = this.dispatch.conversationKey(data.conversationId);
        const owner = randomUUID();
        let owned = false;
        while (valid()) {
            if (Date.now() >= deadline) {
                const existing = await redis.get(attemptKey);
                await this.finish(
                    record,
                    existing === 'acknowledged' ? 'acknowledged' : existing === 'started' ? 'uncertain' : 'expired',
                    { detail: 'deadline passed before the activity could be sent' }
                );
                return true;
            }
            if (await redis.set(ownerKey, owner, 'PX', Math.max(1000, deadline - Date.now() + 5000), 'NX')) {
                owned = true;
                break;
            }
            await sleep(20);
        }
        if (!owned) return false;
        try {
            if (!valid()) return false;
            const retryKey = `${attemptKey}:retry`;
            const retention = this.dispatch.retentionSeconds;
            let existing = await redis.get(attemptKey);
            if (existing && existing !== 'started' && existing !== 'retrying') {
                const state: DeliveryState = ['acknowledged', 'rejected', 'expired', 'uncertain'].includes(existing)
                    ? (existing as DeliveryState)
                    : 'uncertain';
                if (state === 'acknowledged') await this.echo(record);
                await this.finish(record, state);
                return true;
            }
            // Losing Redis receipts must fail closed even if Kafka retained the record.
            if (!(await redis.exists(this.dispatch.receiptKey(jobId)))) {
                await this.finish(record, 'uncertain', { detail: 'delivery receipt missing from Redis' });
                return true;
            }
            if (existing) await this.dispatch.adaptive.fail(data);
            const saved = await redis.hgetall(retryKey);
            // Legacy interrupted attempts count against the budget too. The bot need not deduplicate.
            let attempts = Number(saved.attempts || (existing ? 1 : 0));
            let nextAttemptAt = Number(saved.nextAttemptAt || (existing ? Date.now() + this.retry.delay(attempts) : 0));
            let outcome: DeliveryState = saved.outcome === 'rejected' ? 'rejected' : 'uncertain';
            let failure: DeliveryFailure = {};
            if (existing && !saved.attempts) {
                await redis.multi().hset(retryKey, { attempts, nextAttemptAt }).expire(retryKey, retention).exec();
            }
            while (valid() && Date.now() < deadline && attempts < this.retry.maxAttempts) {
                // Keep both the FIFO lane and cross-process conversation owner while backing off.
                // Every attempt must reacquire rate/adaptive admission, not just the first send.
                let waiting = false;
                let backingOff = false;
                const permit: FusePermit = {};
                const ticket =
                    this.admission && data.activity.id && data.activity.type !== 'typing'
                        ? this.admission.watch(this.dispatch.adaptive.request(data))
                        : undefined;
                try {
                    while (valid() && Date.now() < deadline) {
                        const backoff = Math.max(0, nextAttemptAt - Date.now());
                        const cooldown =
                            backoff ||
                            (await this.limiter.acquire(data.endpoint, await this.dispatch.adaptive.enabledFor(data)));
                        if (
                            this.dispatch.adaptive.equilibriumEnabled &&
                            cooldown &&
                            (await this.dispatch.adaptive.failFastOutage(data))
                        ) {
                            await this.dispatch.adaptive.fail(data, true);
                            await this.finish(record, 'rejected', {
                                attempts,
                                detail: 'bot outage: not waiting in retry queue'
                            });
                            return true;
                        }
                        if (
                            this.dispatch.adaptive.operatorEnabled &&
                            deadline - Date.now() < 50 &&
                            (await this.dispatch.adaptive.enabledFor(data)) &&
                            (await this.dispatch.adaptive.tuningFor(data)).controller === 'capacitor'
                        ) {
                            await this.dispatch.adaptive.fail(data, true);
                            await this.finish(record, 'expired', {
                                attempts,
                                detail: 'less than 50 ms left for bot acknowledgement'
                            });
                            return true;
                        }
                        const delay =
                            cooldown || (await this.dispatch.adaptive.acquire(data, attempts > 0, deadline, permit));
                        if (delay < 0) {
                            await this.dispatch.adaptive.fail(data, true);
                            await this.finish(record, 'rejected', {
                                attempts,
                                detail: 'bot outage: immediate admission unavailable'
                            });
                            return true;
                        }
                        if (delay === 0) break;
                        if (!waiting) {
                            waiting = true;
                            this.rateLimitedTasks++;
                        }
                        if (backoff && !backingOff) {
                            backingOff = true;
                            this.retryingTasks++;
                        }
                        // Recheck the endpoint and FIFO after a hint. Retry-After and
                        // retry backoff have their own clocks and are never interrupted.
                        const ms = Math.max(1, Math.min(delay, 250, deadline - Date.now()));
                        if (ticket && !cooldown) await ticket.wait(ms);
                        else await sleep(ms);
                    }
                } finally {
                    ticket?.close();
                    if (waiting) this.rateLimitedTasks--;
                    if (backingOff) this.retryingTasks--;
                }
                if (!valid() || Date.now() >= deadline) {
                    await this.dispatch.adaptive.fail(data, true);
                    break;
                }
                const timeout = Math.max(
                    1,
                    Math.min(positiveInteger(this.dispatch.config, 'BOT_HTTP_TIMEOUT_MS', 5000), deadline - Date.now())
                );
                // Claim and count atomically before HTTP. An interrupted attempt consumes its budget;
                // replay observes a conservative wait and cannot reset the counter or bypass expiry.
                const claimed = Number(
                    await RedisCommands.claimAttempt.execute(
                        redis,
                        attemptKey,
                        retryKey,
                        ownerKey,
                        owner,
                        retention,
                        Date.now() + timeout + this.retry.delay(attempts + 1),
                        this.retry.maxAttempts
                    )
                );
                if (claimed < 0) throw new Error('Dispatch conversation ownership lost');
                if (!claimed) {
                    await this.dispatch.adaptive.fail(data, true);
                    existing = await redis.get(attemptKey);
                    await this.finish(record, existing === 'acknowledged' ? 'acknowledged' : 'expired', {
                        attempts,
                        detail: 'attempt budget or deadline already used by an earlier attempt'
                    });
                    return true;
                }
                attempts = claimed;
                await this.dispatch.setStatus(data.activity.id!, 'dispatching');
                if (!valid() || Date.now() >= deadline) {
                    await this.dispatch.adaptive.fail(data, true);
                    break;
                }
                if (attempts > 1) this.retryAttempts++;
                outcome = 'uncertain';
                let retryable = false;
                let status: number | undefined;
                let retryAfter: unknown;
                let queueBudgetTimeout = false;
                let transportFailure = false;
                let fuseFailure = false;
                const httpTimeout = Math.max(1, Math.min(timeout, deadline - Date.now()));
                this.accountHttp();
                this.activeBotRequests++;
                try {
                    await axios.post(data.endpoint, data.activity, {
                        timeout: httpTimeout,
                        maxRedirects: 0,
                        maxContentLength: 1024 * 1024,
                        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': data.activity.id! }
                    });
                    outcome = 'acknowledged';
                } catch (error) {
                    queueBudgetTimeout =
                        this.dispatch.adaptive.equilibriumEnabled &&
                        isQueueBudgetTimeout(
                            error,
                            httpTimeout,
                            positiveInteger(this.dispatch.config, 'BOT_HTTP_TIMEOUT_MS', 5000)
                        );
                    transportFailure = isOperatorTransportFailure(
                        error,
                        httpTimeout,
                        positiveInteger(this.dispatch.config, 'BOT_HTTP_TIMEOUT_MS', 5000)
                    );
                    fuseFailure =
                        !!permit.base &&
                        countsTowardFuse(
                            error,
                            httpTimeout,
                            positiveInteger(this.dispatch.config, 'BOT_HTTP_TIMEOUT_MS', 5000)
                        );
                    retryable = this.retry.retryable(error);
                    if (axios.isAxiosError(error)) {
                        status = error.response?.status;
                        retryAfter = error.response?.headers['retry-after'];
                        if (status) outcome = 'rejected';
                    }
                    failure = { err: error, status, attempts };
                } finally {
                    this.accountHttp();
                    this.activeBotRequests--;
                }
                const retry = retryable && attempts < this.retry.maxAttempts;
                nextAttemptAt = Date.now() + this.retry.delay(attempts, retryAfter);
                // Persist the outcome BEFORE ancillary feedback/echo work. Redis uncertainty cannot
                // reset retry budgets, turn an acknowledged send into a retry, or lose Retry-After.
                // Retain a known response in memory during a Redis outage. Re-entering process()
                // here could forget a long Retry-After or resend an already acknowledged activity.
                let unsaved = false;
                for (;;) {
                    try {
                        const stored = await RedisCommands.recordAttemptOutcome.execute(
                            redis,
                            attemptKey,
                            retryKey,
                            ownerKey,
                            retry ? 'retrying' : outcome,
                            retention,
                            nextAttemptAt,
                            outcome,
                            owner,
                            permit.base ?? '',
                            permit.generation ?? '',
                            fuseFailure ? '1' : '0',
                            permit.threshold ?? 0,
                            permit.windowMs ?? 0,
                            permit.ackRequest ?? ''
                        );
                        if (!stored) throw new Error('Dispatch conversation ownership lost');
                        break;
                    } catch (error: unknown) {
                        if (Date.now() >= deadline) throw error;
                        if (!unsaved)
                            this.logger.warn(
                                { err: error, 'event.action': 'bot_delivery', obf: this.ids(record) },
                                `Bot delivery outcome '${outcome}' not saved to Redis; retrying`
                            );
                        unsaved = true;
                        await sleep(Math.min(200, deadline - Date.now()));
                    }
                }
                if (outcome !== 'acknowledged')
                    await this.dispatch.adaptive.fail(data, queueBudgetTimeout, transportFailure);
                if (await this.limiter.feedback(data.endpoint, status, retryAfter)) this.overloadResponses++;
                if (!retry) {
                    if (outcome === 'acknowledged') await this.echo(record);
                    await this.finish(record, outcome, failure);
                    return true;
                }
                // A retry is routine under at-least-once delivery; only the final failure is an error.
                this.logger.log(
                    {
                        'event.action': 'bot_delivery_retry',
                        ...(status ? { 'http.response.status_code': status } : {}),
                        obf: {
                            ...this.ids(record),
                            attempt: attempts,
                            max_attempts: this.retry.maxAttempts,
                            retry_in_ms: Math.max(0, nextAttemptAt - Date.now()),
                            cause: failure.err instanceof Error ? failure.err.message : undefined
                        }
                    },
                    `Bot delivery attempt ${attempts}/${this.retry.maxAttempts} failed; retrying`
                );
            }
            if (!valid()) return false;
            // Exhaustion/deadline is a visible BotError, never an acknowledgement or a late send.
            outcome = attempts ? outcome : 'expired';
            await redis.set(attemptKey, outcome, 'EX', retention);
            await this.finish(
                record,
                outcome,
                attempts ? { ...failure, attempts } : { detail: 'deadline passed before the activity could be sent' }
            );
            return true;
        } finally {
            await RedisCommands.releaseOwner.execute(redis, ownerKey, owner);
        }
    }

    private async echo(record: DispatchRecord) {
        const data = record.data;
        if (data.seq !== null)
            await this.store.saveAndPublish(data.conversationId, data.seq, data.activity, `dispatch-${record.jobId}`);
        else
            await this.dispatch.redis.publish(
                conversationChannel(data.conversationId),
                JSON.stringify({ seq: null, activity: data.activity })
            );
    }

    /**
     * Record the final state. A delivery that ends without the bot's acknowledgement breaks the
     * at-least-once promise, so it is one `error` line and one APM error. Replays of an activity
     * that already finished stay quiet: the failure is reported once per message.
     */
    private async finish(record: DispatchRecord, state: DeliveryState, failure: DeliveryFailure = {}) {
        // A deadline/replayed duplicate must not overwrite an acknowledgement recorded concurrently.
        const [final, prior] = (await RedisCommands.finalizeDelivery.execute(
            this.dispatch.redis,
            this.dispatch.attemptKey(record.jobId),
            this.dispatch.statusKey(record.data.activity.id!),
            this.dispatch.admissionKey(),
            state,
            Date.now(),
            this.dispatch.retentionSeconds,
            record.jobId,
            record.data.activity.id!,
            this.dispatch.completionChannel()
        )) as [DeliveryState, string];
        const transaction = apm.currentTransaction;
        if (transaction) {
            transaction.result = final;
            transaction.setOutcome(final === 'acknowledged' ? 'success' : 'failure');
        }
        if (final === 'acknowledged') return;
        const previous = prior ? (JSON.parse(prior) as { state: DeliveryState }).state : undefined;
        if (previous && previous !== 'queued' && previous !== 'dispatching') return;
        const message = `Bot delivery failed: ${final}${failure.detail ? ` (${failure.detail})` : ''}`;
        const obf = { ...this.ids(record), attempts: failure.attempts, max_attempts: this.retry.maxAttempts };
        this.logger.error(
            {
                ...(failure.err instanceof Error ? { err: failure.err } : {}),
                'event.action': 'bot_delivery',
                'event.outcome': 'failure',
                'event.reason': final,
                ...(failure.status ? { 'http.response.status_code': failure.status } : {}),
                obf
            },
            message
        );
        apm.captureError(failure.err instanceof Error ? failure.err : new Error(message), {
            custom: { ...obf, state: final, status: failure.status }
        });
    }

    healthy() {
        return this.running && !this.consumerFailure;
    }

    async onModuleDestroy() {
        this.running = false;
        if (this.health) this.health.consumer = false;
        clearInterval(this.commitRetry);
        clearInterval(this.controlTimer);
        this.loop.disable();
        await this.consumer.stop();
        await this.scheduler.drain();
        await Promise.all([...this.progress.values()].map(state => state.commit));
        await this.consumer.disconnect();
        await this.admission?.stop();
    }
}
