import { AdaptiveDelivery, AdaptiveDispatch } from './adaptive-delivery';
import { RedisCommands } from '../redis/redis-commands';
import { AdaptiveModel } from './adaptive-policy';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Activity } from 'botframework-schema';
import { randomUUID } from 'crypto';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import Redis from 'ioredis';
import { ActivityStoreService } from '../directline/activity-store.service';
import { DispatchData, DispatchService, digest } from './dispatch.service';
import { DispatchWorkerService } from './dispatch-worker.service';
import { conversationChannel } from '../directline/conversation-stream.types';
import { Admin, Kafka, logLevel } from 'kafkajs';

const integration = process.env.OBF_TEST_REDIS_URI && process.env.OBF_TEST_KAFKA_BROKERS ? describe : describe.skip;
jest.setTimeout(30000);
integration('v2 Kafka dispatch with real Redis receipts', () => {
    let redis: Redis, subscriber: Redis, dispatch: DispatchService, bot: Server, endpoint: string;
    let workers: DispatchWorkerService[];
    let received: string[];
    let ackDelay: number, botStatus: number;
    let reset: boolean;
    let active: number, peakActive: number;
    let delays: Map<string, number>;
    let arrivals: number[], retryAfter: string | undefined;
    let responses: Map<string, Array<{ status: number; retryAfter?: string; reset?: boolean }>>;
    let prefix: string;
    let admin: Admin, topic: string;
    const wait = async (predicate: () => Promise<boolean> | boolean) => {
        const deadline = Date.now() + 15000;
        while (!(await predicate())) {
            if (Date.now() > deadline) throw new Error('test deadline');
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    };
    const data = (id: string, conv = 'conv'): DispatchData => ({
        conversationId: `${prefix}-${conv}`,
        activity: { id: `${prefix}-${conv}|${id}`, type: 'message', text: 'hello' } as Activity,
        seq: Number(id),
        endpoint,
        queuedAt: Date.now(),
        fingerprint: 'same-body'
    });
    const startWorker = async () => {
        const worker = new DispatchWorkerService(dispatch, new ActivityStoreService(redis));
        await worker.onModuleInit();
        workers.push(worker);
        return worker;
    };
    beforeEach(async () => {
        prefix = `obf-dispatch-test-${randomUUID()}`;
        received = [];
        responses = new Map();
        arrivals = [];
        retryAfter = undefined;
        ackDelay = 20;
        botStatus = 200;
        reset = false;
        active = 0;
        peakActive = 0;
        delays = new Map();
        workers = [];
        redis = new Redis(process.env.OBF_TEST_REDIS_URI!);
        subscriber = redis.duplicate();
        await redis.ping();
        bot = createServer((req, res) => {
            let body = '';
            req.on('data', chunk => {
                body += String(chunk);
            });
            req.on('end', () => {
                const id = (JSON.parse(body) as Activity).id!;
                received.push(id);
                arrivals.push(Date.now());
                active++;
                peakActive = Math.max(peakActive, active);
                res.once('close', () => {
                    active--;
                });
                const response = responses.get(id)?.shift();
                if (reset || response?.reset) res.destroy();
                else
                    setTimeout(
                        () => {
                            const pause = response?.retryAfter ?? retryAfter;
                            if (pause) res.setHeader('Retry-After', pause);
                            res.writeHead(response?.status ?? botStatus).end('{}');
                        },
                        delays.get(id) ?? ackDelay
                    );
            });
        });
        await new Promise<void>(resolve => bot.listen(0, '127.0.0.1', resolve));
        endpoint = `http://127.0.0.1:${(bot.address() as AddressInfo).port}`;
        topic = `obf-local-dispatch-test-${randomUUID()}`;
        admin = new Kafka({
            brokers: process.env.OBF_TEST_KAFKA_BROKERS!.split(','),
            logLevel: logLevel.ERROR
        }).admin();
        await admin.connect();
        await admin.createTopics({
            waitForLeaders: false,
            topics: [{ topic, numPartitions: 1, replicationFactor: 1 }]
        });
        // A newly created topic can briefly report UNKNOWN_TOPIC_OR_PARTITION before its leader
        // appears. Wait for metadata readiness, without retrying the test or masking other errors.
        await wait(async () => {
            try {
                const metadata = await admin.fetchTopicMetadata({ topics: [topic] });
                const partitions = metadata.topics[0]?.partitions;
                return partitions?.length === 1 && partitions[0].leader >= 0;
            } catch (error) {
                if ([3, 5, 6].includes((error as { code: number }).code)) return false;
                throw error;
            }
        });
        dispatch = new DispatchService(
            redis,
            new ConfigService({
                REDIS_URI: process.env.OBF_TEST_REDIS_URI,
                DISPATCH_PREFIX: `${prefix}-${randomUUID()}`,
                KAFKA_BROKERS: process.env.OBF_TEST_KAFKA_BROKERS,
                KAFKA_DISPATCH_TOPIC: topic,
                KAFKA_DISPATCH_PARTITIONS: '1',
                KAFKA_SECURITY_PROTOCOL: 'PLAINTEXT',
                DISPATCH_CONCURRENCY: '4',
                BOT_DISPATCH_RATE_PER_SECOND: '0',
                BOT_DISPATCH_BURST: '1',
                BOT_DISPATCH_BACKOFF_MS: '1000',
                DISPATCH_ACK_POLL_MS: '100',
                KAFKA_FETCH_WAIT_MS: '100',
                DISPATCH_MAX_PENDING: '4',
                DISPATCH_MAX_AGE_MS: '30000',
                BOT_HTTP_TIMEOUT_MS: '1000',
                BOT_DELIVERY_MAX_ATTEMPTS: '4',
                BOT_DELIVERY_RETRY_BASE_MS: '50',
                BOT_DELIVERY_RETRY_MAX_MS: '200',
                DISPATCH_SEND_TIMEOUT_MS: '10000'
            }),
            undefined,
            subscriber
        );
        await dispatch.onModuleInit();
    });
    afterEach(async () => {
        await Promise.all(workers.map(worker => worker.onModuleDestroy()));
        await dispatch.onModuleDestroy();
        await subscriber.quit();
        await admin.deleteTopics({ topics: [topic] });
        await admin.disconnect();
        let cursor = '0';
        do {
            const [next, keys] = await redis.scan(cursor, 'MATCH', `${dispatch.prefix}:*`, 'COUNT', 100);
            cursor = next;
            if (keys.length) await redis.del(...keys);
        } while (cursor !== '0');
        await redis.quit();
        await new Promise<void>(resolve => bot.close(() => resolve()));
    });

    it('atomically bounds admission across concurrent producers', async () => {
        const results = await Promise.allSettled(
            Array.from({ length: 12 }, (_, i) => dispatch.enqueue(data(String(i))))
        );
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(4);
        expect(await redis.zcard(dispatch.admissionKey())).toBe(4);
    });
    it('concurrent idempotent requests return one stable activity ID', async () => {
        const results = await Promise.all(
            Array.from({ length: 8 }, (_, i) => dispatch.enqueue(data(String(i)), 'retry-key'))
        );
        expect(new Set(results.map(result => result.id)).size).toBe(1);
        expect(await redis.zcard(dispatch.admissionKey())).toBe(1);
        await expect(
            dispatch.enqueue({ ...data('99'), fingerprint: 'different-body' }, 'retry-key')
        ).rejects.toMatchObject({ status: 409 });
    });
    it('maintains dispatch order for one conversation with competing workers', async () => {
        const accepted: Array<{ id: string }> = [];
        for (let i = 0; i < 4; i++) accepted.push(await dispatch.enqueue(data(String(i))));
        await Promise.all([startWorker(), startWorker()]);
        await wait(async () => (await redis.zcard(dispatch.admissionKey())) === 0);
        expect(received).toEqual(accepted.map(item => item.id));
        expect(peakActive).toBe(1);
    });
    it('expires stale queued work without calling the bot', async () => {
        const item = data('0');
        item.queuedAt -= 60000;
        const accepted = await dispatch.enqueue(item);
        await startWorker();
        await wait(async () => (await dispatch.status(accepted.id))?.state === 'expired');
        expect(received).toEqual([]);
        expect(await redis.zcard(dispatch.admissionKey())).toBe(0);
    });
    it('retries an interrupted dispatch claim using the original activity id', async () => {
        const item = data('0');
        const accepted = await dispatch.enqueue(item);
        await redis.set(dispatch.attemptKey(digest(`${item.conversationId}\n${item.activity.id}`)), 'started');
        await startWorker();
        await wait(async () => (await dispatch.status(accepted.id))?.state === 'acknowledged');
        expect(received).toEqual([item.activity.id]);
        const key = dispatch.attemptKey(digest(`${item.conversationId}\n${item.activity.id}`));
        expect(await redis.hget(`${key}:retry`, 'attempts')).toBe('2');
    });

    it('waits for bot acknowledgement and exposes only the activity ID', async () => {
        ackDelay = 250;
        await startWorker();
        const item = data('1');
        const started = Date.now();
        const receipt = await dispatch.sendAndWait(item);
        expect(Date.now() - started).toBeGreaterThanOrEqual(250);
        expect(receipt).toEqual({ id: item.activity.id });
        expect(received).toEqual([item.activity.id]);
    });

    it('notification wakes the durable receipt read before a long fallback poll', async () => {
        ackDelay = 50;
        dispatch.config.set('DISPATCH_ACK_POLL_MS', '5000');
        await startWorker();
        const started = Date.now();
        expect(await dispatch.sendAndWait(data('1'))).toEqual({ id: data('1').activity.id });
        expect(Date.now() - started).toBeLessThan(1500);
    });

    it('does not trust a notification without a terminal receipt; polling covers missed completion events', async () => {
        ackDelay = 300;
        dispatch.config.set('DISPATCH_ACK_POLL_MS', '50');
        await startWorker();
        const item = data('1');
        let settled = false;
        const pending = dispatch.sendAndWait(item).then(value => {
            settled = true;
            return value;
        });
        await wait(() => received.length === 1);
        await redis.publish(dispatch.completionChannel(), item.activity.id!);
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(settled).toBe(false);
        await subscriber.unsubscribe(dispatch.completionChannel());
        expect(await pending).toEqual({ id: item.activity.id });
    });

    it('paces fast-ACK traffic across conversations instead of recycling slots without a rate bound', async () => {
        ackDelay = 0;
        dispatch.config.set('BOT_DISPATCH_RATE_PER_SECOND', '5');
        dispatch.config.set('BOT_DISPATCH_BURST', '1');
        await startWorker();
        await Promise.all(Array.from({ length: 4 }, (_, i) => dispatch.sendAndWait(data('1', `paced-${i}`))));
        expect(received).toHaveLength(4);
        expect(arrivals[3] - arrivals[0]).toBeGreaterThanOrEqual(570);
        expect(arrivals.slice(1).every((time, i) => time - arrivals[i] >= 175)).toBe(true);
    });

    it('expires a rate-waiting request without sending it after its original deadline', async () => {
        dispatch.config.set('BOT_DISPATCH_RATE_PER_SECOND', '1');
        await startWorker();
        await dispatch.sendAndWait(data('1', 'first'));
        dispatch.config.set('DISPATCH_SEND_TIMEOUT_MS', '100');
        await expect(dispatch.sendAndWait(data('1', 'expired'))).rejects.toMatchObject({ status: 502 });
        await wait(async () => (await redis.zcard(dispatch.admissionKey())) === 0);
        expect(received).toHaveLength(1);
    });

    it.each(['seconds', 'date'])(
        'retries 429 after Retry-After (%s) and returns only the original id',
        async format => {
            await startWorker();
            const item = data('1');
            const pause = format === 'seconds' ? '1' : new Date(Date.now() + 2200).toUTCString();
            responses.set(item.activity.id!, [{ status: 429, retryAfter: pause }, { status: 200 }]);
            expect(await dispatch.sendAndWait(item)).toEqual({ id: item.activity.id });
            expect(received).toEqual([item.activity.id, item.activity.id]);
            expect(arrivals[1] - arrivals[0]).toBeGreaterThanOrEqual(1000);
            if (format === 'date') expect(arrivals[1]).toBeGreaterThanOrEqual(Date.parse(pause));
            expect(await new ActivityStoreService(redis).after(item.conversationId, '-')).toHaveLength(1);
        }
    );

    it('retries 502 with backoff, preserves conversation order and lets other conversations progress', async () => {
        dispatch.config.set('BOT_DELIVERY_RETRY_BASE_MS', '200');
        dispatch.config.set('BOT_DELIVERY_RETRY_MAX_MS', '1000');
        await startWorker();
        const first = data('1', 'A'),
            second = data('2', 'A'),
            other = data('1', 'B');
        responses.set(first.activity.id!, [{ status: 502 }, { status: 502 }, { status: 200 }]);
        for (const item of [first, second, other]) await dispatch.enqueue(item);
        await wait(async () => (await redis.zcard(dispatch.admissionKey())) === 0);
        expect(received.filter(id => id.includes('-A|'))).toEqual([
            first.activity.id,
            first.activity.id,
            first.activity.id,
            second.activity.id
        ]);
        expect(received.indexOf(other.activity.id!)).toBeLessThan(received.lastIndexOf(first.activity.id!));
        const times = arrivals.filter((_time, i) => received[i] === first.activity.id);
        expect(times[1] - times[0]).toBeGreaterThanOrEqual(100);
        expect(times[2] - times[1]).toBeGreaterThanOrEqual(200);
        for (const item of [first, second, other])
            expect((await dispatch.status(item.activity.id!))?.state).toBe('acknowledged');
    });

    it.each(['operator', 'capacitor'])('uses POST evidence with an empty reply list under %s', async strategy => {
        const controller = new AdaptiveDelivery(
            redis,
            new ConfigService({
                BOT_ADAPTIVE_STRATEGY: strategy,
                BOT_ADAPTIVE_ENABLED: true,
                BOT_ADAPTIVE_REPLY_TIMEOUT_MS: 300
            }),
            dispatch.prefix
        );
        Object.assign(dispatch, { adaptive: controller });
        await startWorker();
        const msg = data('1', 'optional'),
            event = data('2', 'optional');
        event.activity.type = 'event';
        await dispatch.enqueue(msg);
        await dispatch.enqueue(event);
        await wait(async () => (await dispatch.status(event.activity.id!))?.state === 'acknowledged');
        const base = controller.key(msg);
        expect(await redis.zcard(base + ':pending')).toBe(0);
        await controller.observe(msg.conversationId, 'v2:' + Date.now() + '-0', msg.activity.id);
        await new Promise(resolve => setTimeout(resolve, 400));
        await controller.tick();
        expect(await redis.hmget(base + ':' + strategy + '-signals', 'acked', 'missing', 'confirmed')).toEqual([
            '2',
            null,
            null
        ]);
        expect(await redis.exists(controller.request(msg), controller.request(event))).toBe(0);
        expect(received).toEqual([msg.activity.id, event.activity.id]);
    });
    it('retries a silent Web Chat reaction in order, counts its 502, and waits only for the message', async () => {
        const controller = new AdaptiveDelivery(
            redis,
            new ConfigService({
                BOT_ADAPTIVE_STRATEGY: 'capacitor',
                BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
                BOT_ADAPTIVE_ENABLED: true,
                BOT_ADAPTIVE_REPLY_TIMEOUT_MS: 1000
            }),
            dispatch.prefix
        );
        Object.assign(dispatch, { adaptive: controller });
        await startWorker();
        const reaction = data('1', 'reaction'),
            message = data('2', 'reaction');
        reaction.activity = {
            ...reaction.activity,
            type: 'event',
            name: 'webchat/reaction',
            value: { tags: ['positive'] }
        };
        responses.set(reaction.activity.id!, [{ status: 502 }, { status: 200 }]);
        await dispatch.enqueue(reaction);
        await dispatch.enqueue(message);
        await wait(async () => (await dispatch.status(message.activity.id!))?.state === 'acknowledged');
        expect(received).toEqual([reaction.activity.id, reaction.activity.id, message.activity.id]);
        expect((await dispatch.status(reaction.activity.id!))?.state).toBe('acknowledged');
        const base = controller.key(message);
        expect(await redis.zcard(base + ':fuse:faults')).toBe(1);
        expect(await redis.zrange(base + ':pending', 0, -1)).toEqual([controller.request(message)]);
        await controller.observe(message.conversationId, 'v2:' + Date.now() + '-0');
        await new Promise(resolve => setTimeout(resolve, 1100));
        await controller.tick();
        expect(await redis.hmget(base + ':capacitor-signals', 'confirmed', 'missing')).toEqual(['1', null]);
        expect(await redis.zcard(base + ':pending')).toBe(0);
    });

    it.each([20, 1])('counts two bot 502s on one job with fuse tolerance %i and keeps retry order', async threshold => {
        const controller = new AdaptiveDelivery(
            redis,
            new ConfigService({
                BOT_ADAPTIVE_STRATEGY: 'capacitor',
                BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
                BOT_ADAPTIVE_ENABLED: true
            }),
            dispatch.prefix
        );
        Object.assign(dispatch, { adaptive: controller });
        await startWorker();
        const first = data('1', 'fused'),
            second = data('2', 'fused');
        const key = controller.key(first) + ':fuse';
        if (threshold !== 20)
            await redis.set(
                controller.key(first) + ':settings',
                JSON.stringify({ revision: 1, overrides: { capacitorFuseThreshold: threshold } })
            );
        responses.set(first.activity.id!, [{ status: 502 }, { status: 502 }, { status: 200 }]);
        await dispatch.enqueue(first);
        await dispatch.enqueue(second);
        await wait(async () => (await dispatch.status(second.activity.id!))?.state === 'acknowledged');
        expect(received).toEqual([first.activity.id, first.activity.id, first.activity.id, second.activity.id]);
        if (threshold === 20) {
            expect(await redis.exists(key)).toBe(0);
            expect(await redis.zcard(key + ':faults')).toBe(2);
            return;
        }
        expect(await redis.hget(key, 'trip')).toBeTruthy();
        expect(await redis.hget(key, 'ack')).toBe('1');
        expect(await redis.hget(key, 'reply')).toBeNull();
        await controller.observe(second.conversationId, 'v2:' + Date.now() + '-0', second.activity.id);
        expect(await redis.hget(key, 'reply')).toBe('1');
    });

    it('recovers a connection reset with a retry instead of losing the message', async () => {
        await startWorker();
        const item = data('1');
        responses.set(item.activity.id!, [{ status: 200, reset: true }, { status: 200 }]);
        expect(await dispatch.sendAndWait(item)).toEqual({ id: item.activity.id });
        expect(received).toEqual([item.activity.id, item.activity.id]);
    });

    it('does not shorten Retry-After to squeeze a retry into the original deadline', async () => {
        dispatch.config.set('DISPATCH_SEND_TIMEOUT_MS', '400');
        await startWorker();
        const item = data('1');
        responses.set(item.activity.id!, [{ status: 429, retryAfter: '5' }, { status: 200 }]);
        await expect(dispatch.sendAndWait(item)).rejects.toMatchObject({ status: 502 });
        await wait(async () => (await redis.zcard(dispatch.admissionKey())) === 0);
        expect(received).toEqual([item.activity.id]);
    });

    it('recovers a persisted retry schedule without resetting its budget or next-attempt time', async () => {
        const item = data('1');
        await dispatch.enqueue(item);
        const key = dispatch.attemptKey(digest(`${item.conversationId}\n${item.activity.id}`));
        const nextAttemptAt = Date.now() + 1800;
        await redis.set(key, 'retrying', 'EX', 60);
        await redis.hset(`${key}:retry`, { attempts: 3, nextAttemptAt, outcome: 'rejected' });
        botStatus = 502;
        await startWorker();
        await wait(async () => (await redis.zcard(dispatch.admissionKey())) === 0);
        expect(received).toEqual([item.activity.id]);
        expect(arrivals[0]).toBeGreaterThanOrEqual(nextAttemptAt);
        expect(await redis.hget(`${key}:retry`, 'attempts')).toBe('4');
        expect((await dispatch.status(item.activity.id!))?.state).toBe('rejected');
    });

    it('keeps retry order and Retry-After across worker handover', async () => {
        const firstWorker = await startWorker();
        const first = data('1'),
            second = data('2');
        responses.set(first.activity.id!, [{ status: 429, retryAfter: '5' }, { status: 200 }]);
        await dispatch.enqueue(first);
        await dispatch.enqueue(second);
        await wait(() => received.length === 1);
        await startWorker();
        await firstWorker.onModuleDestroy();
        workers = workers.filter(worker => worker !== firstWorker);
        await wait(async () => (await redis.zcard(dispatch.admissionKey())) === 0);
        expect(received).toEqual([first.activity.id, first.activity.id, second.activity.id]);
        expect(arrivals[1] - arrivals[0]).toBeGreaterThanOrEqual(5000);
        expect(peakActive).toBe(1);
        for (const item of [first, second])
            expect((await dispatch.status(item.activity.id!))?.state).toBe('acknowledged');
    });

    it('retains a known Retry-After when saving the HTTP outcome temporarily fails', async () => {
        await startWorker();
        const evaluate = RedisCommands.recordAttemptOutcome.execute.bind(
            RedisCommands.recordAttemptOutcome
        ) as typeof RedisCommands.recordAttemptOutcome.execute;
        let failures = 0;
        const spy = jest.spyOn(RedisCommands.recordAttemptOutcome, 'execute').mockImplementation((...args) => {
            if (args[0] === redis && failures++ < 2) return Promise.reject(new Error('injected receipt outage'));
            return evaluate(...args);
        });
        try {
            const item = data('1');
            responses.set(item.activity.id!, [{ status: 429, retryAfter: '1' }, { status: 200 }]);
            expect(await dispatch.sendAndWait(item)).toEqual({ id: item.activity.id });
            expect(received).toEqual([item.activity.id, item.activity.id]);
            expect(arrivals[1] - arrivals[0]).toBeGreaterThanOrEqual(1000);
            expect(failures).toBeGreaterThanOrEqual(2);
        } finally {
            spy.mockRestore();
        }
    });

    it('can disable retries with a one-attempt budget', async () => {
        dispatch.config.set('BOT_DELIVERY_MAX_ATTEMPTS', '1');
        botStatus = 502;
        await startWorker();
        await expect(dispatch.sendAndWait(data('1'))).rejects.toMatchObject({ status: 502 });
        expect(received).toHaveLength(1);
    });

    it.each([400, 401, 403, 404, 429, 500, 502, 503, 504, 599])(
        'maps exhausted/permanent bot HTTP %i to Direct Line BotError',
        async status => {
            botStatus = status;
            await startWorker();
            await expect(dispatch.sendAndWait(data('1'))).rejects.toMatchObject({
                status: 502,
                response: { error: { code: 'BotError', message: 'Failed to send activity: bot returned an error' } }
            });
            expect(received).toHaveLength(status === 429 || status >= 500 ? 4 : 1);
        }
    );

    it.each(['reset', 'timeout'])('maps a bot %s to 502 without echoing failed input', async failure => {
        reset = failure === 'reset';
        ackDelay = 250;
        dispatch.config.set('BOT_HTTP_TIMEOUT_MS', '100');
        await startWorker();
        const item = data('1');
        await expect(dispatch.sendAndWait(item)).rejects.toMatchObject({ status: 502 });
        expect(await new ActivityStoreService(redis).after(item.conversationId, '-')).toHaveLength(0);
        expect(received).toHaveLength(4);
    });

    it('does not deliver timed-out queued work after a worker starts', async () => {
        dispatch.config.set('DISPATCH_SEND_TIMEOUT_MS', '100');
        const item = data('1');
        await expect(dispatch.sendAndWait(item)).rejects.toMatchObject({ status: 502 });
        await startWorker();
        await wait(async () => (await redis.zcard(dispatch.admissionKey())) === 0);
        expect(received).toEqual([]);
        expect((await dispatch.status(item.activity.id!))?.state).toBe('expired');
    });

    it('a duplicate pending send waits for the original acknowledgement and dispatches once', async () => {
        ackDelay = 250;
        await startWorker();
        const first = dispatch.sendAndWait(data('1'), 'same-send');
        await wait(() => received.length === 1);
        const second = dispatch.sendAndWait(data('2'), 'same-send');
        const receipts = await Promise.all([first, second]);
        expect(receipts[0]).toEqual(receipts[1]);
        expect(received).toHaveLength(1);
    });

    it('echoes acknowledged typing through PubSub without retaining it for replay', async () => {
        const subscriber = redis.duplicate();
        const item = data('1');
        item.activity.type = 'typing';
        item.seq = null;
        const messages: string[] = [];
        subscriber.on('message', (_channel, body) => messages.push(body));
        try {
            await subscriber.subscribe(conversationChannel(item.conversationId));
            await startWorker();
            expect(await dispatch.sendAndWait(item)).toEqual({ id: item.activity.id });
            await wait(() => messages.length === 1);
            expect(JSON.parse(messages[0])).toEqual({ seq: null, activity: item.activity });
            expect(await new ActivityStoreService(redis).after(item.conversationId, '-')).toHaveLength(0);
        } finally {
            await subscriber.quit();
        }
    });

    it('runs different conversations in one partition concurrently while keeping each conversation FIFO', async () => {
        ackDelay = 300;
        await startWorker();
        const a1 = data('1', 'A'),
            a2 = data('2', 'A'),
            b1 = data('1', 'B'),
            b2 = data('2', 'B');
        const accepted: Array<{ id: string }> = [];
        for (const item of [a1, a2, b1, b2]) accepted.push(await dispatch.enqueue(item));
        await wait(async () => (await redis.zcard(dispatch.admissionKey())) === 0);
        expect(peakActive).toBe(2);
        expect(received.filter(id => id.includes('-A|'))).toEqual([a1.activity.id, a2.activity.id]);
        expect(received.filter(id => id.includes('-B|'))).toEqual([b1.activity.id, b2.activity.id]);
        for (const receipt of accepted) expect((await dispatch.status(receipt.id))?.state).toBe('acknowledged');
    });

    it('a fast session cannot commit an offset beyond an unfinished slower session', async () => {
        const slow = data('1', 'slow'),
            fast = data('1', 'fast');
        delays.set(slow.activity.id!, 800);
        await startWorker();
        await dispatch.enqueue(slow);
        await wait(() => received.includes(slow.activity.id!));
        await dispatch.enqueue(fast);
        await wait(async () => (await dispatch.status(fast.activity.id!))?.state === 'acknowledged');
        expect((await dispatch.status(slow.activity.id!))?.state).toBe('dispatching');
        const before = await admin.fetchOffsets({ groupId: dispatch.groupId, topics: [topic] });
        expect(BigInt(before[0].partitions[0].offset)).toBeLessThan(1n);
        await wait(async () => {
            const after = await admin.fetchOffsets({ groupId: dispatch.groupId, topics: [topic] });
            return after[0].partitions[0].offset === '2';
        });
    });

    it('a shared conversation owner prevents dispatch while another worker still owns the session', async () => {
        const item = data('1');
        await redis.set(dispatch.conversationKey(item.conversationId), 'other-worker', 'PX', 10000);
        await startWorker();
        const pending = dispatch.sendAndWait(item);
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(received).toHaveLength(0);
        await redis.del(dispatch.conversationKey(item.conversationId));
        expect(await pending).toEqual({ id: item.activity.id });
        expect(received).toEqual([item.activity.id]);
    });

    it('bounds simultaneous bot calls independently of the Kafka partition count', async () => {
        ackDelay = 250;
        dispatch.config.set('DISPATCH_CONCURRENCY', '2');
        await startWorker();
        for (let i = 0; i < 4; i++) await dispatch.enqueue(data('1', `session-${i}`));
        await wait(async () => (await redis.zcard(dispatch.admissionKey())) === 0);
        expect(received).toHaveLength(4);
        expect(peakActive).toBe(2);
    });

    it('preserves queued conversation order when a second worker joins and the first leaves mid-flight', async () => {
        ackDelay = 2000;
        dispatch.config.set('BOT_HTTP_TIMEOUT_MS', '5000');
        const first = await startWorker();
        const items = Array.from({ length: 4 }, (_, i) => data(String(i + 1), 'rebalance'));
        for (const item of items) await dispatch.enqueue(item);
        await wait(() => received.length >= 1);
        await startWorker();
        await first.onModuleDestroy();
        workers = workers.filter(worker => worker !== first);
        await wait(async () => (await redis.zcard(dispatch.admissionKey())) === 0);
        expect(received).toEqual(items.map(item => item.activity.id));
        expect(peakActive).toBe(1);
        for (const item of items) expect((await dispatch.status(item.activity.id!))?.state).toBe('acknowledged');
    });
    it('excludes a sample when its request expires after adaptive admission but before HTTP dispatch', async () => {
        const controller = new AdaptiveDelivery(
            redis,
            new ConfigService({
                BOT_ADAPTIVE_REQUIRED_ACTIVITY_TYPES: 'message',
                BOT_ADAPTIVE_ENABLED: 'true',
                BOT_ADAPTIVE_WINDOW_MS: '100',
                BOT_ADAPTIVE_REPLY_TIMEOUT_MS: '3000'
            }),
            dispatch.prefix
        );
        Object.assign(dispatch, { adaptive: controller });
        const acquire = controller.acquire.bind(controller) as (item: AdaptiveDispatch) => Promise<number>;
        jest.spyOn(controller, 'acquire').mockImplementation(async item => {
            const delay = await acquire(item);
            if (!delay) await new Promise(resolve => setTimeout(resolve, 1100));
            return delay;
        });
        await startWorker();
        const item = data('1');
        item.deadline = Date.now() + 1000;
        await dispatch.enqueue(item);
        await wait(async () => (await dispatch.status(item.activity.id!))?.state === 'expired');
        await controller.tick();
        const model = JSON.parse((await redis.get(`${controller.key(item)}:model`))!) as AdaptiveModel;
        expect(received).toHaveLength(0);
        expect(model.successes).toBe(0);
        expect(model.failures).toBe(0);
        expect(model.skipped).toBe(1);
    });

    describe('failure reporting', () => {
        let info: jest.SpyInstance<unknown, unknown[]>;
        let error: jest.SpyInstance<unknown, unknown[]>;
        const lines = (spy: jest.SpyInstance<unknown, unknown[]>, action: string) =>
            spy.mock.calls.filter(
                ([fields]) => (fields as Record<string, unknown> | undefined)?.['event.action'] === action
            );

        beforeEach(() => {
            info = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
            error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        });
        afterEach(() => jest.restoreAllMocks());

        it('logs each retry at info and the exhausted delivery once as an error', async () => {
            botStatus = 502;
            await startWorker();
            const item = data('1');
            await expect(dispatch.sendAndWait(item)).rejects.toMatchObject({ status: 502, reason: 'rejected' });
            await wait(() => lines(error, 'bot_delivery').length > 0);
            expect(lines(info, 'bot_delivery_retry')).toHaveLength(3);
            expect(lines(error, 'bot_delivery')).toHaveLength(1);
            expect(lines(error, 'bot_delivery')[0][0]).toMatchObject({
                'event.outcome': 'failure',
                'event.reason': 'rejected',
                'http.response.status_code': 502,
                obf: { conversation_id: item.conversationId, activity_id: item.activity.id, attempts: 4 }
            });
        });

        it('keeps a delivery that succeeds after a retry out of the error log', async () => {
            await startWorker();
            const item = data('1');
            responses.set(item.activity.id!, [{ status: 502 }, { status: 200 }]);
            await expect(dispatch.sendAndWait(item)).resolves.toEqual({ id: item.activity.id });
            expect(lines(info, 'bot_delivery_retry')).toHaveLength(1);
            expect(lines(error, 'bot_delivery')).toHaveLength(0);
        });

        it('reports an activity that expired in the queue without being sent', async () => {
            const item = data('1');
            item.deadline = Date.now() + 200;
            await dispatch.enqueue(item);
            await new Promise(resolve => setTimeout(resolve, 300));
            await startWorker();
            await wait(() => lines(error, 'bot_delivery').length > 0);
            expect(received).toHaveLength(0);
            expect(lines(error, 'bot_delivery')).toHaveLength(1);
            expect(lines(error, 'bot_delivery')[0][0]).toMatchObject({ 'event.reason': 'expired' });
        });
    });
});
