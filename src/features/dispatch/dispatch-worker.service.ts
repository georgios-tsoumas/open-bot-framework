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
import { ElasticWorkers } from './elastic-workers';
import { monitorEventLoopDelay, performance } from 'perf_hooks';

interface PartitionProgress {
    entries: Array<{ offset: string; done: boolean }>;
    commit: Promise<void>;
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
        void this.dispatch.adaptive.tick().catch(() => this.logger.warn('Adaptive delivery observations unavailable'));
    }

    constructor(
        private readonly dispatch: DispatchService,
        private readonly store: ActivityStoreService,
        @Optional() private readonly health?: DispatchHealthService
    ) {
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
            this.logger.error('Kafka dispatch consumer crashed');
        });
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
        if (this.elastic || this.dispatch.adaptive.enabled) {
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
                    if (!message.value) throw new Error('Empty Kafka dispatch record');
                    const record = JSON.parse(message.value.toString()) as DispatchRecord;
                    if (
                        !record.jobId ||
                        !record.data?.activity?.id ||
                        !record.data.conversationId ||
                        message.key?.toString() !== record.data.conversationId
                    )
                        throw new Error('Invalid Kafka dispatch envelope');
                    const entry = { offset: message.offset, done: false };
                    state.entries.push(entry);
                    // Advance fetch position, not the committed recovery offset. Completion advances
                    // only the contiguous completed prefix, so fast sessions cannot skip a slow record.
                    resolveOffset(message.offset);
                    void this.scheduler
                        .submit(record.data.conversationId, async () => {
                            while (valid()) {
                                try {
                                    return await this.process(record, valid);
                                } catch {
                                    this.logger.warn('Dispatch receipt unavailable; retaining Kafka offset for retry');
                                    await sleep(200);
                                }
                            }
                            return false;
                        })
                        .then(done => {
                            if (done && valid()) {
                                entry.done = true;
                                this.commitCompleted(batch.partition, state);
                            }
                        })
                        .catch(() => this.logger.error('Dispatch scheduling failed'));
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
            } catch {
                // Leave entries in place. A later completion retries; restart replays safely.
                this.logger.warn('Kafka completion offset not committed');
            }
        });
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
                    existing === 'acknowledged' ? 'acknowledged' : existing === 'started' ? 'uncertain' : 'expired'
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
            const existing = await redis.get(attemptKey);
            if (existing) {
                // An interrupted external side effect is never automatically repeated.
                const state =
                    existing === 'acknowledged' || existing === 'rejected' || existing === 'expired'
                        ? existing
                        : 'uncertain';
                if (state === 'acknowledged') await this.echo(record);
                await this.finish(record, state);
                return true;
            }
            // Losing Redis receipts must fail closed even if Kafka retained the record.
            if (!(await redis.exists(this.dispatch.receiptKey(jobId)))) {
                await this.finish(record, 'uncertain');
                return true;
            }
            // Hold the conversation owner while waiting, but do not claim an external side effect.
            // Shutdown/rebalance and the original request deadline still bound admission.
            let waiting = false;
            try {
                while (valid() && Date.now() < deadline) {
                    const cooldown = await this.limiter.acquire(data.endpoint, this.dispatch.adaptive.enabled);
                    const delay = cooldown || (await this.dispatch.adaptive.acquire(data));
                    if (delay === 0) break;
                    if (!waiting) {
                        waiting = true;
                        this.rateLimitedTasks++;
                    }
                    await sleep(Math.max(1, Math.min(delay, 250, deadline - Date.now())));
                }
            } finally {
                if (waiting) this.rateLimitedTasks--;
            }
            if (!valid()) {
                await this.dispatch.adaptive.fail(data, true);
                return false;
            }
            if (Date.now() >= deadline) {
                await this.dispatch.adaptive.fail(data, true);
                await this.finish(record, 'expired');
                return true;
            }
            if (!(await redis.set(attemptKey, 'started', 'EX', this.dispatch.retentionSeconds, 'NX'))) {
                await this.dispatch.adaptive.fail(data, true);
                throw new Error('Dispatch attempt changed');
            }
            await this.dispatch.setStatus(data.activity.id!, 'dispatching');
            if (!valid() || Date.now() >= deadline) {
                await this.dispatch.adaptive.fail(data, true);
                await redis.set(attemptKey, 'expired', 'EX', this.dispatch.retentionSeconds);
                await this.finish(record, 'expired');
                return true;
            }
            let outcome: DeliveryState = 'uncertain';
            this.accountHttp();
            this.activeBotRequests++;
            try {
                await axios.post(data.endpoint, data.activity, {
                    timeout: Math.max(
                        1,
                        Math.min(
                            positiveInteger(this.dispatch.config, 'BOT_HTTP_TIMEOUT_MS', 5000),
                            deadline - Date.now()
                        )
                    ),
                    maxRedirects: 0,
                    maxContentLength: 1024 * 1024,
                    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': data.activity.id! }
                });
                outcome = 'acknowledged';
            } catch (error) {
                if (axios.isAxiosError(error) && error.response?.status) {
                    outcome = 'rejected';
                    if (
                        await this.limiter.feedback(
                            data.endpoint,
                            error.response.status,
                            error.response.headers['retry-after']
                        )
                    )
                        this.overloadResponses++;
                }
            } finally {
                this.accountHttp();
                this.activeBotRequests--;
            }
            if (outcome !== 'acknowledged') await this.dispatch.adaptive.fail(data);
            await redis.set(attemptKey, outcome, 'EX', this.dispatch.retentionSeconds);
            if (outcome === 'acknowledged') await this.echo(record);
            await this.finish(record, outcome);
            return true;
        } finally {
            await redis.eval(
                "if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0",
                1,
                ownerKey,
                owner
            );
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

    private async finish(record: DispatchRecord, state: DeliveryState) {
        // A deadline/replayed duplicate must not overwrite an acknowledgement recorded concurrently.
        await this.dispatch.redis.eval(
            `local attempt = redis.call('GET',KEYS[1]); local state = ARGV[1];
             if attempt == 'acknowledged' or attempt == 'rejected' then state = attempt end
             redis.call('SET',KEYS[2],cjson.encode({state=state,updatedAt=tonumber(ARGV[2])}),'EX',ARGV[3]);
             redis.call('ZREM',KEYS[3],ARGV[4]);
             redis.call('PUBLISH',ARGV[6],ARGV[5]); return 1`,
            3,
            this.dispatch.attemptKey(record.jobId),
            this.dispatch.statusKey(record.data.activity.id!),
            this.dispatch.admissionKey(),
            state,
            Date.now(),
            this.dispatch.retentionSeconds,
            record.jobId,
            record.data.activity.id!,
            this.dispatch.completionChannel()
        );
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
    }
}
