/* Local v2 failure experiments. Uses a dedicated persistent Redis; never production credentials. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fork, execFileSync } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { JwtService } = require('@nestjs/jwt');
const Redis = require('ioredis');
const WebSocket = require('ws');
const { startEmulatedBot } = require('./emulated-bot.cjs');
const { createTestKafka } = require('./test-kafka.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 20000) {
    const deadline = Date.now() + timeout;
    while (!(await predicate())) {
        if (Date.now() > deadline) throw new Error('Condition timed out');
        await sleep(50);
    }
}
async function main() {
    const uri = process.env.OBF_TEST_REDIS_URI;
    assert(uri, 'OBF_TEST_REDIS_URI is required');
    const output = path.resolve(process.argv[2] || '/tmp/obf-v2');
    fs.mkdirSync(output, { recursive: true });
    const events = [],
        results = [],
        children = [],
        sockets = [];
    const trace = fs.createWriteStream(path.join(output, 'trace.ndjson'));
    const metrics = fs.createWriteStream(path.join(output, 'metrics.ndjson'));
    const record = entry => {
        const event = { time: Date.now(), ...entry };
        events.push(event);
        trace.write(JSON.stringify(event) + '\n');
    };
    const secret = randomUUID(),
        prefix = `obf-v2-test-${randomUUID()}`;
    const jwt = new JwtService({ secret });
    const allowedOrigins = new Set();
    const bot = await startEmulatedBot({
        botToken: jwt.sign({ sub: 'emulated-bot' }, { expiresIn: 7200 }),
        record,
        allowedOrigins
    });
    const redis = new Redis(uri);
    redis.on('error', () => undefined);
    let testKafka;
    const environment = {
        ...process.env,
        REDIS_URI: uri,
        JWT_SECRET: secret,
        TEST_JWT_SECRET: secret,
        TEST_BOT_URL: bot.url,
        DISPATCH_PREFIX: prefix,
        DISPATCH_MAX_PENDING: '64',
        DISPATCH_MAX_AGE_MS: '60000',
        DISPATCH_LOCK_MS: '2000',
        BOT_HTTP_TIMEOUT_MS: '5000',
        DISPATCH_SEND_TIMEOUT_MS: '15000',
        SOCKET_PORT: '0',
        SHUTDOWN_DRAIN_MS: '0',
        WS_CLOSE_TIMEOUT_MS: '200'
    };
    let gateway, api, worker;
    async function start(role) {
        const child = fork(path.join(__dirname, role === 'api' ? 'replica.cjs' : 'v2-role.cjs'), [], {
            env: { ...environment, TEST_ROLE: role, TEST_GATEWAY_URL: gateway?.wsUrl },
            stdio: ['ignore', 'pipe', 'pipe', 'ipc']
        });
        children.push(child);
        const log = fs.createWriteStream(path.join(output, `${role}-${child.pid}.log`));
        child.stdout.pipe(log);
        child.stderr.pipe(log);
        child.on('message', data => {
            if (data.type === 'metrics') metrics.write(JSON.stringify({ role, ...data }) + '\n');
            if (data.type === 'trace') record(data);
        });
        const ready = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`${role} startup timeout`)), 20000);
            child.once('exit', code => {
                clearTimeout(timer);
                reject(new Error(`${role} exited ${code}`));
            });
            child.on('message', data => {
                if (data.type === 'ready') {
                    clearTimeout(timer);
                    resolve(data);
                }
            });
        });
        if (role === 'api') allowedOrigins.add(ready.url);
        return { child, ...ready };
    }
    async function stop(instance, force = false) {
        const child = instance?.child;
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        const ended = new Promise(resolve => child.once('exit', resolve));
        if (force) child.kill('SIGKILL');
        else child.send('stop');
        const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
        await ended;
        clearTimeout(timer);
    }
    async function conversation() {
        const conv = `v2-${randomUUID()}`,
            token = jwt.sign({ bot: 'emulated', site: 'test', conv }, { expiresIn: 7200 });
        const ws = new WebSocket(`${gateway.wsUrl}/v3/directline/conversations/${conv}/stream?t=${token}`);
        sockets.push(ws);
        const replies = [];
        ws.on('message', raw => {
            for (const activity of JSON.parse(raw).activities || []) if (activity.replyToId) replies.push(activity);
        });
        ws.on('error', () => undefined);
        await new Promise((resolve, reject) => {
            ws.once('open', resolve);
            ws.once('error', reject);
        });
        return { conv, token, ws, replies };
    }
    async function post(
        conv,
        key = randomUUID(),
        body = {
            type: 'message',
            text: 'hello',
            from: { id: 'user' },
            channelData: { emulation: { trace: randomUUID() } }
        }
    ) {
        const start = Date.now();
        const response = await fetch(`${api.url}/v3/directline/conversations/${conv.conv}/activities`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${conv.token}`,
                'content-type': 'application/json',
                'idempotency-key': key
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(25000)
        });
        return { status: response.status, result: await response.json(), ms: Date.now() - start, key, body };
    }
    async function status(conv, receipt) {
        const key = createHash('sha256').update(receipt.result.id).digest('hex');
        return JSON.parse(await redis.get(`${prefix}:delivery:${key}`));
    }
    async function test(name, fn) {
        if (process.env.TEST_V2_CASE && !name.startsWith(process.env.TEST_V2_CASE)) return;
        const start = Date.now();
        await fn();
        const result = { name, passed: true, ms: Date.now() - start };
        results.push(result);
        console.log(JSON.stringify(result));
    }
    try {
        testKafka = await createTestKafka(8);
        Object.assign(environment, testKafka.env);
        const persistence = await redis.config('GET', 'appendonly', 'appendfsync', 'maxmemory-policy');
        fs.writeFileSync(
            path.join(output, 'manifest.json'),
            JSON.stringify(
                { version: '2.0.0', node: process.version, prefix, persistence, started: new Date().toISOString() },
                null,
                2
            )
        );
        assert(persistence.includes('yes') && persistence.includes('always') && persistence.includes('noeviction'));
        gateway = await start('gateway');
        environment.SOCKET_PORT = new URL(gateway.wsUrl).port;
        api = await start('api');
        environment.TEST_API_PORT = new URL(api.url).port;
        if (process.env.TEST_V2_CASE) worker = await start('worker');
        await test('send waits through worker absence; acknowledged receipt survives producer restart', async () => {
            const c = await conversation();
            let finished = false;
            const pending = post(c).then(result => {
                finished = true;
                return result;
            });
            await until(async () => Number(await redis.zcard(`${prefix}:pending`)) === 1);
            await sleep(200);
            assert.equal(finished, false);
            assert.equal(c.replies.length, 0);
            worker = await start('worker');
            const first = await pending;
            assert.equal(first.status, 200);
            assert.deepEqual(Object.keys(first.result), ['id']);
            await stop(api);
            api = await start('api');
            const replay = await post(c, first.key, first.body);
            assert.equal(replay.status, 200);
            assert.equal(replay.result.id, first.result.id);
            const second = await post(c);
            assert.equal(second.status, 200);
            await until(() => c.replies.some(reply => reply.replyToId === second.result.id));
            await until(async () => (await status(c, first)).state === 'acknowledged');
            assert(c.replies.some(reply => reply.replyToId === first.result.id));
        });
        await test('early reply does not complete POST before the 4.5 second bot ACK', async () => {
            bot.configure({ ackMs: 4500, replyMs: 0 });
            const c = await conversation();
            let finished = false;
            const pending = post(c).then(result => {
                finished = true;
                return result;
            });
            await until(() => c.replies.length === 1);
            assert.equal(finished, false);
            const sent = await pending;
            assert.equal(sent.status, 200);
            assert(sent.ms >= 4500);
            assert.deepEqual(Object.keys(sent.result), ['id']);
            await until(async () => (await status(c, sent)).state === 'acknowledged');
            record({ event: 'delayed_ack_result', postMs: sent.ms, delivery: await status(c, sent) });
        });
        await test('bot ACK completes POST without waiting for a delayed reply', async () => {
            bot.configure({ ackMs: 0, replyMs: 5500 });
            const c = await conversation(),
                sent = await post(c);
            assert.equal(sent.status, 200);
            assert(sent.ms < 1500);
            assert.equal(c.replies.length, 0);
            await until(() => c.replies.length === 1, 10000);
        });
        for (const [name, behavior] of [
            ['timeout', { ackMs: 5500, replyMs: 0 }],
            ['HTTP 400', { status: 400, noReply: true }],
            ['HTTP 500', { status: 500, noReply: true }],
            ['reset', { reset: true, noReply: true }]
        ])
            await test(`bot ${name} returns 502 BotError`, async () => {
                bot.configure(behavior);
                const sent = await post(await conversation());
                assert.equal(sent.status, 502);
                assert.deepEqual(sent.result, {
                    error: { code: 'BotError', message: 'Failed to send activity: bot returned an error' }
                });
            });
        await test('duplicate enqueue returns the same activity; conflicting reuse returns 409', async () => {
            bot.configure({});
            const c = await conversation(),
                sent = await post(c);
            const duplicate = await post(c, sent.key, sent.body);
            assert.equal(duplicate.result.id, sent.result.id);
            const changed = await post(c, sent.key, { ...sent.body, text: 'different' });
            assert.equal(changed.status, 409);
            await until(() => c.replies.length === 1);
            await sleep(300);
            assert.equal(c.replies.length, 1);
        });
        await test('worker killed after bot receipt is recovered as uncertain without resending', async () => {
            bot.configure({ ackMs: 7000, replyMs: 0 });
            const c = await conversation();
            const pending = post(c);
            await until(() => events.some(e => e.event === 'bot_received' && e.activityId.startsWith(c.conv + '|')));
            const id = events.find(e => e.event === 'bot_received' && e.activityId.startsWith(c.conv + '|')).activityId;
            await stop(worker, true);
            worker = await start('worker');
            const sent = await pending;
            assert.equal(sent.status, 502);
            await until(async () => (await status(c, { result: { id } })).state === 'uncertain', 20000);
            assert.equal(events.filter(e => e.event === 'bot_received' && e.activityId === id).length, 1);
            assert.equal(c.replies.length, 1);
            bot.configure({});
            const following = await post(c);
            assert.equal(following.status, 200);
            await until(() => c.replies.length === 2);
            assert.deepEqual(events.filter(e => e.event === 'bot_received' && e.activityId.startsWith(c.conv + '|')).map(e => e.activityId), [id, following.result.id]);
            record({ event: 'worker_recovery_order', original: id, following: following.result.id, followingPostMs: following.ms });
        });
        await test('global admission limit rejects excess backlog while workers are stopped', async () => {
            bot.configure({});
            await stop(worker);
            const c = await conversation();
            const outcomes = [];
            const pending = Array.from({ length: 70 }, () =>
                post(c).then(item => {
                    outcomes.push(item);
                    return item;
                })
            );
            await until(async () => Number(await redis.zcard(`${prefix}:pending`)) === 64 && outcomes.length === 6);
            assert(outcomes.every(item => item.status === 503));
            worker = await start('worker');
            const completed = await Promise.all(pending);
            const accepted = completed.filter(item => item.status === 200);
            assert.equal(accepted.length, 64);
            await until(() => c.replies.length === 64, 30000);
            assert.deepEqual(new Set(c.replies.map(r => r.replyToId)), new Set(accepted.map(r => r.result.id)));
        });
        await test('unacknowledged queued send survives producer and Redis restart', async () => {
            await stop(worker);
            bot.configure({});
            const c = await conversation(),
                key = randomUUID();
            const body = { type: 'message', text: 'hello', from: { id: 'user' } };
            const pending = post(c, key, body).catch(() => ({ status: 'connection-closed' }));
            await until(async () => Number(await redis.zcard(`${prefix}:pending`)) === 1);
            await stop(api, true);
            assert.notEqual((await pending).status, 200);
            const container = process.env.TEST_REDIS_CONTAINER;
            if (container) {
                assert.equal(container, 'obf-v2-redis-20261203', 'Only the dedicated v2 test Redis may be killed');
                execFileSync('docker', ['kill', container]);
                await sleep(500);
                execFileSync('docker', ['start', container]);
                await until(async () => {
                    try {
                        return (await redis.ping()) === 'PONG';
                    } catch {
                        return false;
                    }
                }, 10000);
            }
            api = await start('api');
            worker = await start('worker');
            const sent = await post(c, key, body);
            assert.equal(sent.status, 200);
            assert.equal(events.filter(e => e.event === 'bot_received' && e.activityId === sent.result.id).length, 1);
            record({ event: 'persisted_send_result', status: sent.status, redisKilled: !!container });
        });
        await test('expired request is never dispatched when a worker returns', async () => {
            await stop(worker);
            const c = await conversation(),
                sent = await post(c);
            assert.equal(sent.status, 502);
            worker = await start('worker');
            await until(async () => Number(await redis.zcard(`${prefix}:pending`)) === 0);
            assert.equal(
                events.filter(e => e.event === 'bot_received' && e.activityId.startsWith(c.conv + '|')).length,
                0
            );
        });
        await test('reply stream survives gateway restart and replays received watermark', async () => {
            const c = await conversation(),
                sent = await post(c);
            await until(() => c.replies.length === 1);
            await stop(gateway);
            gateway = await start('gateway');
            const ws = new WebSocket(`${gateway.wsUrl}/v3/directline/conversations/${c.conv}/stream?t=${c.token}`);
            sockets.push(ws);
            const replies = [];
            ws.on('error', () => undefined);
            ws.on('message', raw => replies.push(...JSON.parse(raw).activities.filter(a => a.replyToId)));
            await until(() => replies.length === 1);
            assert.equal(replies[0].replyToId, sent.result.id);
        });
        if (process.env.TEST_V2_LOAD_SECONDS)
            await test('600 lingering sockets at 50 messages per second', async () => {
                bot.configure({});
                const clients = [];
                for (let i = 0; i < 600; i += 25)
                    clients.push(...(await Promise.all(Array.from({ length: 25 }, () => conversation()))));
                const count = Number(process.env.TEST_V2_LOAD_SECONDS) * 50,
                    timings = [],
                    requests = [],
                    start = Date.now();
                for (let i = 0; i < count; i++) {
                    await sleep(Math.max(0, start + i * 20 - Date.now()));
                    requests.push(
                        post(clients[i % clients.length]).then(result => {
                            assert.equal(result.status, 200);
                            timings.push(result.ms);
                        })
                    );
                }
                await Promise.all(requests);
                await until(() => clients.reduce((sum, c) => sum + c.replies.length, 0) === count, 20000);
                timings.sort((a, b) => a - b);
                record({
                    event: 'load_result',
                    connections: 600,
                    messages: count,
                    postP95Ms: timings[Math.floor(timings.length * 0.95)],
                    replies: count
                });
            });
        fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(results, null, 2));
    } finally {
        sockets.forEach(ws => ws.terminate());
        await Promise.all(children.map(child => stop({ child })));
        await bot.close();
        await testKafka?.close();
        redis.disconnect();
        await Promise.all([new Promise(resolve => trace.end(resolve)), new Promise(resolve => metrics.end(resolve))]);
    }
}
main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
