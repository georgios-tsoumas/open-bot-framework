/* Local controlled endpoint only. Real API/worker/gateway, Redis, Kafka and bot callbacks;
 * fixture bot/credential lookup (no Postgres/S3). Never starts or changes hbf-bot.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { JwtService } = require('@nestjs/jwt');
const Redis = require('ioredis');
const WebSocket = require('ws');
const { startEmulatedBot } = require('./emulated-bot.cjs');
const { createTestKafka } = require('./test-kafka.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async predicate => {
    const deadline = Date.now() + 20000;
    while (!predicate()) {
        assert(Date.now() < deadline, 'Condition timed out');
        await sleep(10);
    }
};
const stats = values => {
    const a = [...values].sort((a, b) => a - b);
    return { count: a.length, mean: a.reduce((x, y) => x + y, 0) / a.length, p50: a[Math.floor(a.length * .5)], p95: a[Math.floor(a.length * .95)] };
};
async function scenario(name, options, output) {
    const uri = process.env.OBF_TEST_REDIS_URI;
    assert(uri && ['127.0.0.1', 'localhost'].includes(new URL(uri).hostname), 'Explicit loopback test Redis required');
    const prefix = `obf-backpressure-${randomUUID()}`, secret = randomUUID();
    const jwt = new JwtService({ secret }), redis = new Redis(uri);
    const children = [], sockets = [], events = [], allowedOrigins = new Set(), tasks = new Set();
    let activeWork = 0, peakWork = 0, testKafka;
    const bot = await startEmulatedBot({
        botToken: jwt.sign({ sub: 'emulated-bot' }, { expiresIn: 3600 }), allowedOrigins,
        record: event => {
            events.push({ time: Date.now(), ...event });
            if (event.event === 'bot_received' && options.workMs) {
                activeWork++; peakWork = Math.max(peakWork, activeWork);
                const timer = setTimeout(() => { activeWork--; tasks.delete(timer); }, options.workMs);
                tasks.add(timer);
            }
        }
    });
    bot.configure({ ackMs: options.ackMs ?? 5, replyMs: options.replyMs ?? 0 });
    async function start(role, env) {
        const child = fork(path.join(__dirname, role === 'api' ? 'replica.cjs' : 'v2-role.cjs'), [], {
            env: { ...process.env, ...env, TEST_ROLE: role }, stdio: ['ignore', 'pipe', 'pipe', 'ipc']
        });
        children.push(child);
        const log = fs.createWriteStream(path.join(output, `${name}-${role}-${child.pid}.log`));
        child.stdout.pipe(log); child.stderr.pipe(log);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error(`${role} startup timeout`)), 30000);
            child.once('exit', code => { clearTimeout(timer); reject(Error(`${role} exited ${code}`)); });
            child.on('message', value => {
                if (value.type === 'ready') { clearTimeout(timer); resolve(value); }
            });
        });
    }
    try {
        await redis.ping();
        testKafka = await createTestKafka(8);
        const env = {
            ...testKafka.env, REDIS_URI: uri, JWT_SECRET: secret, TEST_JWT_SECRET: secret,
            TEST_BOT_URL: bot.url, DISPATCH_PREFIX: prefix, DISPATCH_MAX_PENDING: '256',
            DISPATCH_MAX_AGE_MS: '60000', DISPATCH_SEND_TIMEOUT_MS: '20000', BOT_HTTP_TIMEOUT_MS: '5000',
            DISPATCH_CONCURRENCY: '16', BOT_DISPATCH_RATE_PER_SECOND: String(options.rate ?? 0),
            BOT_DISPATCH_BURST: '1', BOT_DISPATCH_BACKOFF_MS: '1000',
            DISPATCH_ACK_POLL_MS: String(options.pollMs ?? 100),
            TEST_DISABLE_ACK_NOTIFICATIONS: options.pollingOnly ? '1' : '0',
            SOCKET_PORT: '0', SHUTDOWN_DRAIN_MS: '0', WS_CLOSE_TIMEOUT_MS: '200', LOG_LEVEL: 'error'
        };
        const gateway = await start('gateway', env);
        env.SOCKET_PORT = new URL(gateway.wsUrl).port;
        env.TEST_GATEWAY_URL = gateway.wsUrl;
        const api = await start('api', env);
        allowedOrigins.add(api.url);
        // Two independently booted worker processes share the exact same endpoint budget.
        await Promise.all([start('worker', env), start('worker', env)]);
        const clients = await Promise.all(Array.from({ length: options.users }, async () => {
            const conv = `${prefix}-${randomUUID()}`, token = jwt.sign({ bot: 'emulated', site: 'test', conv }, { expiresIn: 3600 });
            const ws = new WebSocket(`${gateway.wsUrl}/v3/directline/conversations/${conv}/stream?t=${token}`), replies = new Set();
            sockets.push(ws);
            ws.on('error', () => undefined);
            ws.on('message', raw => { for (const a of JSON.parse(raw).activities || []) if (a.replyToId) replies.add(a.replyToId); });
            await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
            return { conv, token, replies };
        }));
        const timings = [], ackGaps = [], expected = [], clientOrder = new Map(), started = Date.now();
        await Promise.all(clients.map(async client => {
            const sent = []; clientOrder.set(client.conv, sent);
            for (let i = 0; i < options.messages; i++) {
                const begin = Date.now();
                const response = await fetch(`${api.url}/v3/directline/conversations/${client.conv}/activities`, {
                    method: 'POST', headers: { authorization: `Bearer ${client.token}`, 'content-type': 'application/json' },
                    body: JSON.stringify({ type: 'message', text: 'hello', from: { id: 'test-user' } }),
                    signal: AbortSignal.timeout(25000)
                });
                const value = await response.json(), end = Date.now();
                assert.equal(response.status, 200); assert.deepEqual(Object.keys(value), ['id']);
                const ack = events.find(x => x.event === 'bot_ack_attempt' && x.activityId === value.id);
                assert(ack && end >= ack.time, 'Client success must follow bot acknowledgement');
                timings.push(end - begin); ackGaps.push(end - ack.time); expected.push(value.id); sent.push(value.id);
                await until(() => client.replies.has(value.id));
            }
        }));
        const elapsedMs = Date.now() - started;
        await until(() => activeWork === 0);
        await until(() => events.filter(x => x.event === 'bot_callback_end').length === expected.length);
        assert(events.filter(x => x.event === 'bot_callback_end').every(x => x.status === 200));
        assert.equal(events.filter(x => x.event === 'bot_callback_error').length, 0);
        const arrivals = events.filter(x => x.event === 'bot_received');
        assert.equal(arrivals.length, expected.length);
        assert.equal(new Set(arrivals.map(x => x.activityId)).size, expected.length);
        for (const [conv, sent] of clientOrder) assert.deepEqual(arrivals.filter(x => x.activityId.startsWith(conv + '|')).map(x => x.activityId), sent);
        if (options.rate) {
            // End-to-end arrival times include scheduling jitter after Redis admits each request.
            const span = arrivals.at(-1).time - arrivals[0].time;
            assert(span >= (expected.length - 1) * 1000 / options.rate - 150, 'Aggregate rate was multiplied by replicas');
            assert(peakWork <= Math.ceil(options.rate * options.workMs / 1000) + 2, 'Fast ACKs bypassed the admission budget');
        }
        const result = { name, ...options, workerProcesses: 2, messagesDelivered: expected.length, replies: expected.length,
            elapsedMs, arrivalSpanMs: arrivals.at(-1).time - arrivals[0].time, peakSimulatedUnfinishedWork: peakWork,
            postMs: stats(timings), botAckToClientMs: stats(ackGaps.slice(options.users === 1 && options.messages > 10 ? 10 : 0)),
            observedOrderingViolations: 0, duplicates: 0, prematureAcknowledgements: 0 };
        fs.writeFileSync(path.join(output, `${name}.json`), JSON.stringify(result, null, 2));
        fs.writeFileSync(path.join(output, `${name}-events.json`), JSON.stringify(events));
        console.log(JSON.stringify(result));
        return result;
    } finally {
        sockets.forEach(ws => ws.terminate());
        await Promise.all(children.map(async child => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            const ended = new Promise(resolve => child.once('exit', resolve));
            child.send('stop');
            const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
            await ended; clearTimeout(timer);
        }));
        tasks.forEach(clearTimeout);
        await bot.close(); await testKafka?.close();
        let cursor = '0';
        do {
            const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 100);
            cursor = next; if (keys.length) await redis.del(...keys);
        } while (cursor !== '0');
        await redis.quit();
    }
}
async function main() {
    const output = path.resolve(process.argv[2] || '/tmp/obf-backpressure'); fs.mkdirSync(output, { recursive: true });
    const results = [];
    for (const [name, options] of [
        ['polling-20ms', { users: 1, messages: 100, pollingOnly: true, pollMs: 20 }],
        ['completion-notifications', { users: 1, messages: 100 }],
        ['fast-ack-unlimited', { users: 50, messages: 2, workMs: 2000 }],
        ['fast-ack-budget-10', { users: 50, messages: 2, workMs: 2000, rate: 10 }],
        ['early-reply-delayed-ack', { users: 1, messages: 1, ackMs: 500, replyMs: 0 }]
    ]) {
        if (process.env.TEST_BACKPRESSURE_CASE && process.env.TEST_BACKPRESSURE_CASE !== name) continue;
        results.push(await scenario(name, options, output));
    }
    assert(results.length, 'Unknown TEST_BACKPRESSURE_CASE');
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(results, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
