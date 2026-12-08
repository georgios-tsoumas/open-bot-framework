import {
    BadRequestException,
    ConflictException,
    Inject,
    Injectable,
    Logger,
    OnModuleDestroy,
    OnModuleInit,
    Optional,
    ServiceUnavailableException
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Activity } from 'botframework-schema';
import { createHash } from 'crypto';
import { Kafka, Producer, Partitioners } from 'kafkajs';
import Redis from 'ioredis';
import { REDIS_CLIENT, REDIS_SUBSCRIBER } from '../redis/redis.constants';
import { positiveInteger } from '../directline/socket-limits';
import { BotDeliveryException } from './bot-delivery.exception';
import { DispatchDrainingException } from './dispatch-draining.exception';
import { dispatchKafka } from './kafka-config';
import { DispatchHealthService } from './dispatch-health.service';
import { AdaptiveDelivery } from './adaptive-delivery';

export interface DispatchData {
    botConnectionId?: string;
    conversationId: string;
    activity: Activity;
    seq: number | null;
    endpoint: string;
    queuedAt: number;
    fingerprint: string;
    deadline?: number;
}
export type DeliveryState = 'queued' | 'dispatching' | 'acknowledged' | 'uncertain' | 'rejected' | 'expired';
export interface DispatchRecord {
    jobId: string;
    data: DispatchData;
    published?: boolean;
}
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/** Kafka producer and internal receipts. No bot HTTP work runs in the API process. */
@Injectable()
export class DispatchService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(DispatchService.name);
    readonly kafka: Kafka;
    readonly topic: string;
    readonly groupId: string;
    private readonly producer: Producer;
    readonly prefix: string;
    readonly adaptive: AdaptiveDelivery;
    readonly partitions: number;
    readonly maxPending: number;
    readonly maxAgeMs: number;
    readonly retentionSeconds: number;
    private reconciliation?: NodeJS.Timeout;
    private probing = false;
    private closing = false;
    private polling = false;
    private activeSends = 0;
    private draining = false;
    private wakeVersion = 0;
    private nextReceiptSweep = 0;
    private readonly dirtyReceipts = new Set<string>();
    private wakePoll?: () => void;
    private readonly onCompletion = (channel: string, id: string) => {
        if (channel === this.completionChannel() && [...this.waiters].some(waiter => waiter.id === id)) {
            this.dirtyReceipts.add(id);
            this.wakeAcknowledgements();
        }
    };
    private readonly waiters = new Set<{
        id: string;
        deadline: number;
        jobId: string;
        resolve: (value: { id: string }) => void;
        reject: (error: Error) => void;
    }>();

    constructor(
        @Inject(REDIS_CLIENT) readonly redis: Redis,
        readonly config: ConfigService,
        @Optional() private readonly health?: DispatchHealthService,
        @Optional() @Inject(REDIS_SUBSCRIBER) private readonly subscriber?: Redis
    ) {
        this.prefix = config.get<string>('DISPATCH_PREFIX') || 'obf-v2-kafka';
        this.adaptive = new AdaptiveDelivery(redis, config, this.prefix);
        this.topic = config.getOrThrow<string>('KAFKA_DISPATCH_TOPIC');
        this.groupId = config.get<string>('KAFKA_DISPATCH_GROUP') || `${this.topic}-workers`;
        this.partitions = positiveInteger(config, 'KAFKA_DISPATCH_PARTITIONS', 32);
        this.kafka = dispatchKafka(config);
        const partitioner = Partitioners.DefaultPartitioner();
        this.producer = this.kafka.producer({
            allowAutoTopicCreation: false,
            idempotent: true,
            maxInFlightRequests: 1,
            createPartitioner: () => args => {
                if (args.partitionMetadata.length !== this.partitions)
                    throw new Error('Kafka partition count changed; refusing to remap active conversations');
                return partitioner(args);
            }
        });
        this.maxPending = positiveInteger(config, 'DISPATCH_MAX_PENDING', 4096);
        this.maxAgeMs = positiveInteger(config, 'DISPATCH_MAX_AGE_MS', 60000);
        this.retentionSeconds = positiveInteger(config, 'DISPATCH_RETENTION_SECONDS', 86400);
        if (this.retentionSeconds * 1000 <= this.maxAgeMs)
            throw new Error('Dispatch retention must exceed maximum job age');
        if (this.health) {
            this.health.apiLoad = () => ({ waitingSends: this.activeSends, maxWaitingSends: this.maxPending });
            this.health.globalLoad = async () => {
                const [pending, first] = await Promise.all([
                    this.redis.zcard(this.admissionKey()),
                    this.redis.zrange(this.admissionKey(), 0, 0)
                ]);
                const raw = first[0] ? await this.redis.get(this.receiptKey(first[0])) : null;
                const record = raw ? (JSON.parse(raw) as DispatchRecord) : null;
                return {
                    pending,
                    maxPending: this.maxPending,
                    earliestDeadlineRequestAgeMs: record
                        ? Math.max(0, Date.now() - record.data.queuedAt)
                        : pending
                          ? null
                          : 0
                };
            };
        }
    }

    async onModuleInit() {
        const admin = this.kafka.admin();
        try {
            await admin.connect();
            const metadata = await admin.fetchTopicMetadata({ topics: [this.topic] });
            if (metadata.topics[0]?.partitions.length !== this.partitions)
                throw new Error(
                    'Kafka dispatch topic is missing or its partition count differs from KAFKA_DISPATCH_PARTITIONS'
                );
        } finally {
            await admin.disconnect();
        }
        const topology = JSON.stringify({
            transport: 'kafka',
            topic: this.topic,
            group: this.groupId,
            partitions: this.partitions
        });
        await this.redis.set(`${this.prefix}:topology`, topology, 'NX');
        if ((await this.redis.get(`${this.prefix}:topology`)) !== topology)
            throw new Error('Dispatch topology changed; drain and migrate to a new DISPATCH_PREFIX and topic');
        await this.producer.connect();
        if (this.subscriber) {
            this.subscriber.on('message', this.onCompletion);
            // PubSub only accelerates durable receipt reads; polling covers reconnects and missed events.
            await this.subscriber.subscribe(this.completionChannel());
        }
        if (this.health) this.health.producer = true;
        this.reconciliation = setInterval(() => {
            void this.reconcileReservations().catch((err: unknown) =>
                this.logger.warn({ err }, 'Admission reconciliation unavailable')
            );
            if (this.health && !this.health.producer) void this.probeBroker();
        }, 5000);
        this.reconciliation.unref();
    }
    statusKey(activityId: string) {
        return `${this.prefix}:delivery:${digest(activityId)}`;
    }
    attemptKey(jobId: string) {
        return `${this.prefix}:attempt:${jobId}`;
    }
    admissionKey() {
        return `${this.prefix}:pending`;
    }
    completionChannel() {
        return `${this.prefix}:completed`;
    }

    async status(activityId: string): Promise<{ state: DeliveryState; updatedAt: number } | null> {
        const raw = await this.redis.get(this.statusKey(activityId));
        return raw ? (JSON.parse(raw) as { state: DeliveryState; updatedAt: number }) : null;
    }
    async setStatus(activityId: string, state: DeliveryState) {
        await this.redis.set(
            this.statusKey(activityId),
            JSON.stringify({ state, updatedAt: Date.now() }),
            'EX',
            this.retentionSeconds
        );
    }

    /** A successful Direct Line POST acknowledges bot delivery, never queue admission. */
    async sendAndWait(data: DispatchData, idempotencyKey?: string): Promise<{ id: string }> {
        if (this.closing || this.draining) throw new DispatchDrainingException();
        if (this.activeSends >= this.maxPending) throw new ServiceUnavailableException('Bot dispatch at capacity');
        this.activeSends++;
        try {
            const deadline = Date.now() + positiveInteger(this.config, 'DISPATCH_SEND_TIMEOUT_MS', 15000);
            const receipt = await this.enqueue({ ...data, deadline }, idempotencyKey);
            if (this.closing) throw new BotDeliveryException('shutdown');
            return await new Promise<{ id: string }>((resolve, reject) => {
                this.waiters.add({
                    id: receipt.id,
                    deadline: receipt.deadline ?? deadline,
                    jobId: digest(`${data.conversationId}\n${idempotencyKey || data.activity.id}`),
                    resolve,
                    reject
                });
                this.dirtyReceipts.add(receipt.id);
                this.wakeAcknowledgements();
                void this.pollAcknowledgements();
            });
        } finally {
            this.activeSends--;
        }
    }

    beginDrain() {
        this.draining = true;
    }

    private wakeAcknowledgements() {
        this.wakeVersion++;
        this.wakePoll?.();
    }

    private async waitForAcknowledgement(version: number) {
        if (version !== this.wakeVersion || this.closing) return;
        await new Promise<void>(resolve => {
            const finish = () => {
                clearTimeout(timer);
                this.wakePoll = undefined;
                resolve();
            };
            let earliest = this.nextReceiptSweep;
            for (const waiter of this.waiters) earliest = Math.min(earliest, waiter.deadline);
            const timer = setTimeout(finish, Math.max(1, earliest - Date.now()));
            this.wakePoll = finish;
        });
    }

    /** Coalesce wakeups into one bounded MGET. Notifications never establish delivery on their own. */
    private async pollAcknowledgements() {
        if (this.polling) return;
        this.polling = true;
        try {
            while (this.waiters.size && !this.closing) {
                const version = this.wakeVersion;
                const now = Date.now();
                const sweep = now >= this.nextReceiptSweep;
                const batch = [...this.waiters].filter(
                    waiter => sweep || this.dirtyReceipts.has(waiter.id) || now >= waiter.deadline
                );
                if (sweep) this.nextReceiptSweep = now + positiveInteger(this.config, 'DISPATCH_ACK_POLL_MS', 100);
                batch.forEach(waiter => this.dirtyReceipts.delete(waiter.id));
                if (!batch.length) {
                    await this.waitForAcknowledgement(version);
                    continue;
                }
                try {
                    const states = await this.redis.mget(...batch.map(waiter => this.statusKey(waiter.id)));
                    const expired: typeof batch = [];
                    batch.forEach((waiter, index) => {
                        const state = states[index]
                            ? (JSON.parse(states[index]) as { state: DeliveryState }).state
                            : undefined;
                        if (state === 'acknowledged') {
                            this.waiters.delete(waiter);
                            this.dirtyReceipts.delete(waiter.id);
                            waiter.resolve({ id: waiter.id });
                        } else if (state === 'rejected' || state === 'uncertain' || state === 'expired') {
                            this.waiters.delete(waiter);
                            this.dirtyReceipts.delete(waiter.id);
                            // The worker logged the cause; the filter logs this outcome for the client request.
                            waiter.reject(new BotDeliveryException(state));
                        } else if (Date.now() >= waiter.deadline) {
                            this.waiters.delete(waiter);
                            this.dirtyReceipts.delete(waiter.id);
                            expired.push(waiter);
                        }
                    });
                    if (expired.length) {
                        // The same NX claim used by workers prevents a late dispatch after expiry.
                        const pipeline = this.redis.pipeline();
                        for (const waiter of expired)
                            pipeline.set(this.attemptKey(waiter.jobId), 'expired', 'EX', this.retentionSeconds, 'NX');
                        try {
                            await pipeline.exec();
                        } finally {
                            // No worker outcome before the deadline: worker down, Kafka lag or a slow bot.
                            expired.forEach(waiter => waiter.reject(new BotDeliveryException('ack_timeout')));
                        }
                    }
                } catch (err: unknown) {
                    // The bot outcome cannot be confirmed: never report success on a Redis failure.
                    // One line with the cause for the whole batch; each failed request is logged by the filter.
                    this.logger.error(
                        {
                            err,
                            'event.action': 'bot_delivery',
                            'event.outcome': 'failure',
                            obf: { sends: batch.length }
                        },
                        'Delivery receipts unavailable; failing waiting sends'
                    );
                    batch.forEach(waiter => {
                        this.waiters.delete(waiter);
                        this.dirtyReceipts.delete(waiter.id);
                        waiter.reject(new BotDeliveryException('receipt_store_unavailable'));
                    });
                }
                if (this.waiters.size) await this.waitForAcknowledgement(version);
            }
        } finally {
            this.polling = false;
        }
    }

    async enqueue(data: DispatchData, idempotencyKey?: string) {
        if (idempotencyKey && (idempotencyKey.length > 200 || !idempotencyKey.trim()))
            throw new BadRequestException('Idempotency-Key must contain 1–200 characters');
        const jobId = digest(`${data.conversationId}\n${idempotencyKey || data.activity.id}`);
        const receiptKey = this.receiptKey(jobId);
        try {
            const candidate: DispatchRecord = {
                jobId,
                data: { ...data, deadline: data.deadline ?? data.queuedAt + this.maxAgeMs }
            };
            const raw = (await this.redis.eval(
                `local old = redis.call('GET',KEYS[1]); if old then return old end
                 if redis.call('ZCARD',KEYS[2]) >= tonumber(ARGV[1]) then return false end
                 redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3]);
                 redis.call('ZADD',KEYS[2],ARGV[4],ARGV[5]); return ARGV[2]`,
                2,
                receiptKey,
                this.admissionKey(),
                this.maxPending,
                JSON.stringify(candidate),
                this.retentionSeconds,
                candidate.data.deadline!,
                jobId
            )) as string | null;
            if (!raw) throw new ServiceUnavailableException('Bot queue at capacity');
            const record = JSON.parse(raw) as DispatchRecord;
            if (record.data.fingerprint !== data.fingerprint)
                throw new ConflictException('Idempotency-Key was already used for a different activity');
            await this.redis.set(
                this.statusKey(record.data.activity.id!),
                JSON.stringify({ state: 'queued', updatedAt: Date.now() }),
                'EX',
                this.retentionSeconds,
                'NX'
            );
            if (!record.published) {
                // Ambiguous producer retries may append duplicates; the stable attempt receipt fences HTTP side effects.
                await this.producer.send({
                    topic: this.topic,
                    acks: -1,
                    timeout: 5000,
                    messages: [{ key: record.data.conversationId, value: JSON.stringify(record) }]
                });
                if (this.health) this.health.producer = true;
                await this.redis.set(
                    receiptKey,
                    JSON.stringify({ ...record, published: true }),
                    'EX',
                    this.retentionSeconds
                );
            }
            return {
                id: record.data.activity.id!,
                deadline: record.data.deadline,
                deliveryState: (await this.status(record.data.activity.id!))?.state ?? 'queued'
            };
        } catch (error) {
            if (error instanceof ConflictException || error instanceof ServiceUnavailableException) throw error;
            if (this.health) this.health.producer = false;
            // Kafka may have accepted the record even when the producer did not receive its acknowledgement.
            // The cause (Kafka or Redis) travels with the exception so the filter logs it as an error.
            throw new ServiceUnavailableException('Enqueue outcome unavailable; retry with the same Idempotency-Key', {
                cause: error
            });
        }
    }

    receiptKey(jobId: string) {
        return `${this.prefix}:receipt:${jobId}`;
    }
    conversationKey(conversationId: string) {
        return `${this.prefix}:owner:${digest(conversationId)}`;
    }

    private async probeBroker() {
        if (this.probing || this.closing) return;
        this.probing = true;
        const admin = this.kafka.admin();
        try {
            await admin.connect();
            const metadata = await admin.fetchTopicMetadata({ topics: [this.topic] });
            if (this.health && !this.closing)
                this.health.producer = metadata.topics[0]?.partitions.length === this.partitions;
        } catch (err: unknown) {
            /* Remain unready until the next successful probe. */
            this.logger.debug({ err }, 'Kafka broker probe failed');
        } finally {
            await admin.disconnect().catch(() => undefined);
            this.probing = false;
        }
    }

    /** Expired admission reservations cannot hold capacity indefinitely if a producer or worker disappears. */
    async reconcileReservations() {
        const stale = await this.redis.zrangebyscore(this.admissionKey(), '-inf', Date.now(), 'LIMIT', 0, 100);
        for (const id of stale) {
            await this.redis.set(this.attemptKey(id), 'expired', 'EX', this.retentionSeconds, 'NX');
            await this.redis.zrem(this.admissionKey(), id);
        }
    }

    async onModuleDestroy() {
        this.closing = true;
        if (this.health) this.health.producer = false;
        // Drain should have emptied this; anything left is answered with 502 and the client retries.
        if (this.waiters.size)
            this.logger.warn(
                { 'event.action': 'bot_delivery', obf: { sends: this.waiters.size } },
                'Shutting down with sends still waiting for a bot acknowledgement'
            );
        this.waiters.forEach(waiter => waiter.reject(new BotDeliveryException('shutdown')));
        this.waiters.clear();
        this.dirtyReceipts.clear();
        this.wakeAcknowledgements();
        clearInterval(this.reconciliation);
        if (this.subscriber) {
            this.subscriber.removeListener('message', this.onCompletion);
            await this.subscriber.unsubscribe(this.completionChannel()).catch(() => undefined);
        }
        await this.producer.disconnect();
    }
}
