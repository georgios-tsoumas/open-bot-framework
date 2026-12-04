/* node load-tests/resilience/run.cjs OUTPUT_DIRECTORY [delays|linger] */
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { JwtService } = require('@nestjs/jwt');
const WebSocket = require('ws');
const { startEmulatedBot } = require('./emulated-bot.cjs');
const { createTestKafka } = require('./test-kafka.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const percentile = (values, p) =>
    values.length
        ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]
        : null;

async function main() {
    if (!process.env.OBF_TEST_REDIS_URI) throw new Error('Set OBF_TEST_REDIS_URI to a dedicated test Redis');
    const output = path.resolve(process.argv[2] || 'resilience-results');
    fs.mkdirSync(output, { recursive: true });
    const traceFile = fs.createWriteStream(path.join(output, 'trace.ndjson'));
    const metricFile = fs.createWriteStream(path.join(output, 'metrics.ndjson'));
    const rows = new Map();
    const record = entry => {
        const event = { time: Date.now(), ...entry };
        traceFile.write(JSON.stringify(event) + '\n');
        if (event.trace && rows.has(event.trace)) rows.get(event.trace).events.push(event);
    };
    const secret = randomUUID();
    const jwt = new JwtService({ secret });
    const botToken = jwt.sign({ sub: 'emulated-bot' }, { expiresIn: 7200 });
    const allowedOrigins = new Set();
    const bot = await startEmulatedBot({ botToken, record, allowedOrigins });
    const replicas = [];
    const roles = [];
    const children = [];
    const v2 = process.env.TEST_V2 === '1';
    let testKafka;
    const prefix = `obf-comparison-${randomUUID()}`;
    const sockets = new Set();
    const summaries = [];
    let stage = 'startup';
    async function startReplica(index, role) {
        const child = fork(path.join(__dirname, role && role !== 'api' ? 'v2-role.cjs' : 'replica.cjs'), [], {
            env: {
                ...process.env,
                TEST_JWT_SECRET: secret,
                TEST_BOT_URL: bot.url,
                ...(v2
                    ? {
                          TEST_ROLE: role,
                          JWT_SECRET: secret,
                          REDIS_URI: process.env.OBF_TEST_REDIS_URI,
                          DISPATCH_PREFIX: prefix,
                          ...testKafka.env,
                          DISPATCH_CONCURRENCY: process.env.DISPATCH_CONCURRENCY || '256',
                          DISPATCH_MAX_PENDING: '4096',
                          DISPATCH_SEND_TIMEOUT_MS: '15000',
                          BOT_HTTP_TIMEOUT_MS: '5000',
                          SOCKET_PORT: '0',
                          SHUTDOWN_DRAIN_MS: '0',
                          TEST_GATEWAY_URL: roles[0]?.wsUrl
                      }
                    : {})
            },
            stdio: ['ignore', 'pipe', 'pipe', 'ipc']
        });
        // Include children that fail readiness so startup failures cannot leave test roles running.
        children.push(child);
        const log = fs.createWriteStream(path.join(output, `replica-${index}.log`));
        child.stdout.pipe(log);
        child.stderr.pipe(log);
        child.on('message', message => {
            if (message.type === 'trace') record(message);
            if (message.type === 'metrics')
                metricFile.write(JSON.stringify({ stage, replica: index, role, ...message }) + '\n');
        });
        const ready = await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('replica startup timeout')), Number(process.env.TEST_STARTUP_TIMEOUT_MS || 20000));
            child.once('exit', code => {
                clearTimeout(timeout);
                reject(new Error(`replica exited ${code}`));
            });
            child.on('message', message => {
                if (message.type === 'ready') {
                    clearTimeout(timeout);
                    resolve(message);
                }
            });
        });
        allowedOrigins.add(ready.url);
        return { child, ...ready };
    }
    async function connect(index, conv = `emulation-${randomUUID()}`, watermark = '-') {
        const token = jwt.sign({ bot: 'emulated', site: 'test', conv }, { expiresIn: 7200 });
        const replica = replicas[index];
        const ws = new WebSocket(
            `${replica.wsUrl}/v3/directline/conversations/${conv}/stream?t=${token}&watermark=${encodeURIComponent(watermark)}`
        );
        sockets.add(ws);
        const connection = { ws, conv, token, index, watermark, received: 0 };
        ws.on('message', raw => {
            const frame = JSON.parse(raw.toString());
            if (frame.watermark) connection.watermark = frame.watermark;
            for (const activity of frame.activities || []) {
                if (!activity.replyToId) continue;
                connection.received++;
                record({
                    event: 'client_reply',
                    trace: activity.channelData?.emulation?.trace,
                    replyToId: activity.replyToId,
                    conv
                });
            }
        });
        ws.on('close', (code, reason) => {
            sockets.delete(ws);
            record({ event: 'client_close', conv, code, reason: reason.toString() });
        });
        ws.on('error', error => record({ event: 'client_socket_error', conv, error: error.message }));
        await new Promise((resolve, reject) => {
            ws.once('open', resolve);
            ws.once('error', reject);
        });
        return connection;
    }
    async function post(connection, label) {
        const trace = randomUUID();
        const row = { trace, stage: label, conv: connection.conv, events: [] };
        rows.set(trace, row);
        record({ event: 'client_post_start', trace });
        try {
            // Deliberately receive the POST on another replica than the socket owner.
            const replica = replicas[(connection.index + 1) % replicas.length];
            const response = await fetch(`${replica.url}/v3/directline/conversations/${connection.conv}/activities`, {
                method: 'POST',
                headers: { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
                body: JSON.stringify({
                    type: 'message',
                    text: 'hello',
                    from: { id: 'test-user' },
                    channelData: { emulation: { trace } }
                }),
                signal: AbortSignal.timeout(25000)
            });
            const body = await response.text();
            record({ event: 'client_post_end', trace, status: response.status, body });
        } catch (error) {
            record({ event: 'client_post_error', trace, error: error.message });
        }
        return row;
    }
    function summarize(label) {
        const selected = [...rows.values()].filter(row => row.stage === label);
        const postMs = [],
            deliveryMs = [],
            callbackDeliveryMs = [];
        const codes = {};
        let replies = 0,
            replyDespitePostFailure = 0,
            callbackErrors = 0;
        for (const row of selected) {
            const find = type => row.events.find(event => event.event === type);
            const start = find('client_post_start'),
                end = find('client_post_end'),
                reply = find('client_reply'),
                callback = find('bot_callback_start');
            codes[end?.status || 'network-error'] = (codes[end?.status || 'network-error'] || 0) + 1;
            if (end) postMs.push(end.time - start.time);
            if (reply) {
                replies++;
                deliveryMs.push(reply.time - start.time);
                if (callback) callbackDeliveryMs.push(reply.time - callback.time);
                if (end?.status !== 200) replyDespitePostFailure++;
            }
            if (find('bot_callback_error') || (find('bot_callback_end') && find('bot_callback_end').status !== 200))
                callbackErrors++;
        }
        const result = {
            stage: label,
            messages: selected.length,
            postCodes: codes,
            replies,
            replyDespitePostFailure,
            callbackErrors,
            postP95Ms: percentile(postMs, 0.95),
            replyP95Ms: percentile(deliveryMs, 0.95),
            callbackToSocketP95Ms: percentile(callbackDeliveryMs, 0.95),
            bot: bot.metrics()
        };
        summaries.push(result);
        console.log(JSON.stringify(result));
    }
    try {
        testKafka = v2 ? await createTestKafka(Number(process.env.KAFKA_DISPATCH_PARTITIONS || 32)) : undefined;
        fs.writeFileSync(
            path.join(output, 'manifest.json'),
            JSON.stringify(
                {
                    started: new Date().toISOString(),
                    node: process.version,
                    implementation: v2 ? 'v2-kafka-bot-ack' : 'previous-obf',
                    build: process.env.OBF_TEST_DIST || 'current dist',
                    topology: v2 ? 'one API, one worker, one gateway' : 'three integrated API/gateway replicas',
                    kafkaPartitions: v2 ? Number(testKafka.env.KAFKA_DISPATCH_PARTITIONS) : null,
                    workerConcurrency: v2 ? Number(process.env.DISPATCH_CONCURRENCY || 256) : null,
                    botTimeoutMs: 5000,
                    sendDeadlineMs: v2 ? 15000 : null,
                    workload: process.argv[3] || 'delays',
                    connections:
                        process.argv[3] === 'slow-readers'
                            ? 20
                            : (process.argv[3] || 'delays') === 'delays'
                              ? 12
                              : Number(process.env.TEST_CONNECTIONS || 600),
                    offeredMessagesPerSecond:
                        process.argv[3] === 'slow-readers'
                            ? 100
                            : (process.argv[3] || 'delays') === 'delays'
                              ? null
                              : 50,
                    ackMs: Number(process.env.TEST_ACK_MS || 0),
                    replyMs: Number(process.env.TEST_REPLY_MS || 0),
                    redis: 'dedicated local Redis, AOF always, noeviction'
                },
                null,
                2
            )
        );
        if (v2) {
            roles.push(await startReplica('gateway', 'gateway'));
            roles.push(await startReplica('worker', 'worker'));
            const api = await startReplica('api', 'api');
            roles.push(api);
            // Three logical routes share the one API and gateway; same client workload as baseline.
            replicas.push(api, api, api);
        } else for (let i = 0; i < 3; i++) replicas.push(await startReplica(i));
        if ((process.argv[3] || 'delays') === 'delays') {
            const connections = await Promise.all(Array.from({ length: 12 }, (_, i) => connect(i % 3)));
            const cases = [
                ['immediate', {}],
                ['ack4500_reply0', { ackMs: 4500 }],
                ['ack5500_reply0', { ackMs: 5500 }],
                ['ack0_reply5500', { replyMs: 5500 }],
                ['ack5500_reply5500', { ackMs: 5500, replyMs: 5500 }],
                ['bot500_noReply', { status: 500, noReply: true }],
                ['botReset_noReply', { reset: true, noReply: true }]
            ];
            for (const [label, config] of cases) {
                stage = label;
                bot.configure(config);
                const start = Date.now();
                await Promise.all(connections.map(connection => post(connection, label)));
                await sleep(Math.max(100, 6200 - (Date.now() - start)));
                // Queueing can move the final callback beyond the old fixed wall-clock drain.
                if (!config.noReply) {
                    const deadline = Date.now() + (config.replyMs || 0) + 2000;
                    while (
                        [...rows.values()].filter(
                            row => row.stage === label && row.events.some(event => event.event === 'client_reply')
                        ).length < connections.length &&
                        Date.now() < deadline
                    )
                        await sleep(50);
                }
                summarize(label);
            }
        } else if (process.argv[3] === 'upstream-recovery') {
            const connections = [];
            for (let i = 0; i < 600; i += 25)
                connections.push(...(await Promise.all(Array.from({ length: 25 }, (_, j) => connect((i + j) % 3)))));
            for (const [label, ackMs, seconds] of [
                ['healthy_before', 0, 10],
                ['slow_ack', 5500, 15],
                ['healthy_after', 0, 10]
            ]) {
                stage = label;
                bot.configure({ ackMs });
                const pending = new Set(),
                    start = Date.now();
                for (let n = 0; n < seconds * 50; n++) {
                    await sleep(Math.max(0, start + n * 20 - Date.now()));
                    const task = post(connections[n % connections.length], stage);
                    pending.add(task);
                    task.finally(() => pending.delete(task));
                }
                await Promise.all(pending);
                await sleep(1500);
                summarize(stage);
            }
        } else if (process.argv[3] === 'slow-readers') {
            stage = 'slow_readers';
            const connections = await Promise.all(Array.from({ length: 20 }, (_, i) => connect(i % 3)));
            // Pause the TCP reader, not merely the message callback: this creates real transport backpressure.
            for (const connection of connections.slice(0, 8)) connection.ws.pause();
            bot.configure({ replyBytes: 65536 });
            const pending = new Set();
            const start = Date.now();
            for (let n = 0; n < 3000; n++) {
                await sleep(Math.max(0, start + n * 10 - Date.now()));
                const task = post(connections[n % connections.length], stage);
                pending.add(task);
                task.finally(() => pending.delete(task));
            }
            await Promise.all(pending);
            await sleep(2000);
            summarize(stage);
            stage = 'slow_reader_recovery';
            for (const connection of connections.slice(0, 8)) connection.ws.terminate();
            await sleep(2000);
            bot.configure({});
            await Promise.all(connections.slice(8).map(connection => post(connection, stage)));
            await sleep(500);
            summarize(stage);
        } else if (process.argv[3] === 'replace') {
            stage = 'replacements';
            const conv = `emulation-${randomUUID()}`;
            const connections = [];
            for (let i = 0; i < 80; i++) connections.push(await connect(0, conv));
            await sleep(2500);
            record({
                event: 'replacement_result',
                openClients: connections.filter(c => c.ws.readyState === WebSocket.OPEN).length
            });
            await post(connections.at(-1), stage);
            await sleep(300);
            summarize(stage);
        } else if (process.argv[3] === 'failover') {
            stage = 'before_instance_loss';
            const connections = await Promise.all(Array.from({ length: 90 }, (_, i) => connect(i % 3)));
            await Promise.all(connections.map(connection => post(connection, stage)));
            await sleep(500);
            summarize(stage);
            replicas[0].child.kill('SIGKILL');
            await new Promise(resolve => replicas[0].child.once('exit', resolve));
            stage = 'during_instance_loss';
            // The sockets on replica 0 are gone; POST to replica 1 and retain replies there.
            const affected = connections.filter(c => c.index === 0);
            await Promise.all(affected.map(connection => post(connection, stage)));
            await sleep(500);
            stage = 'reconnect_to_survivors';
            await Promise.all(
                affected.map((connection, i) => connect(1 + (i % 2), connection.conv, connection.watermark))
            );
            await sleep(1500);
            summarize('during_instance_loss');
        } else {
            const count = Number(process.env.TEST_CONNECTIONS || 600);
            const duration = Number(process.env.TEST_DURATION_SECONDS || 60);
            stage = 'connect';
            const connections = [];
            for (let i = 0; i < count; i += 25)
                connections.push(
                    ...(await Promise.all(
                        Array.from({ length: Math.min(25, count - i) }, (_, j) => connect((i + j) % 3))
                    ))
                );
            stage = 'linger_50_messages_per_second';
            bot.configure({
                ackMs: Number(process.env.TEST_ACK_MS || 0),
                replyMs: Number(process.env.TEST_REPLY_MS || 0)
            });
            const pending = new Set();
            const start = Date.now();
            for (let n = 0; n < duration * 50; n++) {
                await sleep(Math.max(0, start + n * 20 - Date.now()));
                const task = post(connections[n % connections.length], stage);
                pending.add(task);
                task.finally(() => pending.delete(task));
            }
            await Promise.all(pending);
            await sleep(6500);
            summarize(stage);
            stage = 'idle';
            await sleep(10000);
        }
        fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(summaries, null, 2));
    } finally {
        sockets.forEach(ws => ws.terminate());
        await bot.close();
        await Promise.all(
            children.map(
                child =>
                    new Promise(resolve => {
                        if (child.exitCode !== null || child.signalCode !== null) return resolve();
                        const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
                        child.once('exit', () => {
                            clearTimeout(timer);
                            resolve();
                        });
                        if (child.connected)
                            child.send('stop', error => {
                                if (error) child.kill('SIGTERM');
                            });
                        else child.kill('SIGTERM');
                    })
            )
        );
        await Promise.all([
            new Promise(resolve => traceFile.end(resolve)),
            new Promise(resolve => metricFile.end(resolve))
        ]);
        await testKafka?.close();
    }
}
main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
