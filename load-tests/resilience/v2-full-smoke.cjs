/* Boots all three actual entry points, with real PostgreSQL, Redis and credential APIs. */
const fs = require('node:fs'),
    path = require('node:path'),
    assert = require('node:assert/strict');
const { fork, spawn, execFileSync } = require('node:child_process'),
    { randomUUID } = require('node:crypto');
const bcrypt = require('bcrypt'),
    WebSocket = require('ws');
const { startEmulatedBot } = require('./emulated-bot.cjs');
const { createTestKafka } = require('./test-kafka.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function main() {
    const output = path.resolve(process.argv[2] || '/tmp/obf-v2-full');
    fs.mkdirSync(output, { recursive: true });
    const api = 'http://127.0.0.1:25486',
        secret = randomUUID(),
        password = randomUUID(),
        children = [],
        events = [];
    const bot = await startEmulatedBot({
        botToken: '',
        record: event => events.push(event),
        allowedOrigins: new Set([api])
    });
    let testKafka;
    let containerName, containerEnvFile, launcherChild;
    const supervised = !!process.env.TEST_LAUNCHER || !!process.env.TEST_DOCKER_IMAGE;
    const supervisorEvents = [];
    const env = {
        ...process.env,
        BIND_HOST: '127.0.0.1',
        JWT_SECRET: secret,
        ADMIN_USERNAME: 'v2-local',
        ADMIN_PASSWORD: await bcrypt.hash(password, 4),
        TYPEORM_CONNECTION: 'postgres',
        TYPEORM_HOST: '127.0.0.1',
        TYPEORM_PORT: '25439',
        TYPEORM_USERNAME: 'postgres',
        TYPEORM_PASSWORD: 'obf-local-test-only',
        TYPEORM_DATABASE: 'obf_v2',
        REDIS_URI: process.env.OBF_TEST_REDIS_URI,
        DISPATCH_PREFIX: `full-v2-${randomUUID()}`,
        DISPATCH_MAX_PENDING: '512',
        DIRECTLINE_HOST: api,
        DIRECTLINE_SOCKET_URL: 'ws://127.0.0.1:25492',
        SOCKET_PORT: '25492',
        SHUTDOWN_DRAIN_MS: '0',
        STACK_DRAIN_MS: '100',
        STACK_SHUTDOWN_TIMEOUT_MS: '20000',
        ...(supervised ? { MAX_WS_CONNECTIONS: '1' } : {}),
        BOT_HTTP_TIMEOUT_MS: '5000',
        BOT_DISPATCH_MODE: 'queued',
        STORAGE_ENDPOINT: 'http://127.0.0.1:1',
        STORAGE_BUCKET: 'unused',
        STORAGE_ACCESS_KEY: 'local-test',
        STORAGE_SECRET_KEY: 'local-test',
        ELASTIC_APM_ACTIVE: 'false',
        RATE_LIMIT_MESSAGES_PER_MINUTE: '10000',
        RATE_LIMIT_TOKENS_PER_MINUTE: '10000'
    };
    async function start(entry, port) {
        const child = fork(path.resolve(__dirname, `../../dist/src/${entry}.js`), [], {
            env: { ...env, PORT: String(port) },
            stdio: ['ignore', 'pipe', 'pipe', 'ipc']
        });
        children.push(child);
        const log = fs.createWriteStream(path.join(output, `${entry}.log`));
        child.stdout.pipe(log);
        child.stderr.pipe(log);
        const deadline = Date.now() + 30000;
        for (;;) {
            if (child.exitCode !== null) throw new Error(`${entry} failed to boot; inspect log`);
            try {
                const r = await fetch(`http://127.0.0.1:${port}/health/ready`);
                if (r.ok) break;
            } catch {}
            if (Date.now() > deadline) throw new Error(`${entry} readiness timeout`);
            await sleep(100);
        }
    }
    async function request(url, body, token) {
        const response = await fetch(api + url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify(body)
        });
        const result = await response.json();
        assert(response.ok, `HTTP ${response.status} for ${url}: ${JSON.stringify(result)}`);
        return result;
    }
    let ws;
    try {
        testKafka = await createTestKafka(8);
        Object.assign(env, testKafka.env);
        if (supervised) {
            const launchEnv = { ...env, API_PORT: '25486', GATEWAY_HEALTH_PORT: '25487', WORKER_HEALTH_PORT: '25488' };
            let child;
            if (process.env.TEST_DOCKER_IMAGE) {
                containerName = 'obf-stack-smoke-' + randomUUID();
                containerEnvFile = path.join(output, '.container-test.env');
                const names =
                    /^(TYPEORM_|REDIS_URI$|JWT_SECRET$|ADMIN_|DISPATCH_|KAFKA_|DIRECTLINE_|SOCKET_PORT$|SHUTDOWN_|STACK_|BOT_|STORAGE_|RATE_LIMIT_|MAX_WS_CONNECTIONS$|API_PORT$|GATEWAY_HEALTH_PORT$|WORKER_HEALTH_PORT$|BIND_HOST$)/;
                fs.writeFileSync(
                    containerEnvFile,
                    Object.entries(launchEnv)
                        .filter(([key]) => names.test(key))
                        .map(([key, value]) => key + '=' + value)
                        .join('\n'),
                    { mode: 0o600 }
                );
                child = spawn(
                    'docker',
                    [
                        'run',
                        '--rm',
                        '--init',
                        '--network',
                        'host',
                        '--name',
                        containerName,
                        '--env-file',
                        containerEnvFile,
                        process.env.TEST_DOCKER_IMAGE,
                        ...(process.env.TEST_DOCKER_NPM ? ['npm', 'run', 'start:prod'] : [])
                    ],
                    { stdio: ['ignore', 'pipe', 'pipe'] }
                );
                let pending = '';
                child.stdout.on('data', chunk => {
                    pending += chunk;
                    let newline;
                    while ((newline = pending.indexOf('\n')) >= 0) {
                        const line = pending.slice(0, newline);
                        pending = pending.slice(newline + 1);
                        try {
                            const event = JSON.parse(line);
                            if (event.component === 'obf-supervisor') supervisorEvents.push(event);
                        } catch {}
                    }
                });
            } else {
                child = fork(path.resolve(__dirname, '../../scripts/start-stack.cjs'), [], {
                    env: launchEnv,
                    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
                });
                child.on('message', data => supervisorEvents.push(data));
            }
            launcherChild = child;
            children.push(child);
            const log = fs.createWriteStream(path.join(output, 'launcher.log'));
            child.stdout.pipe(log);
            child.stderr.pipe(log);
            for (const port of [25486, 25487, 25488]) {
                const deadline = Date.now() + 30000;
                for (;;) {
                    assert(child.exitCode === null, 'launcher exited');
                    try {
                        const r = await fetch(`http://127.0.0.1:${port}/health/ready`);
                        if (r.ok) break;
                    } catch {}
                    assert(Date.now() < deadline, 'launcher readiness timeout');
                    await sleep(100);
                }
            }
        } else {
            await start('main', 25486);
            await start('main-gateway', 25487);
            await start('main-worker', 25488);
        }
        assert.equal((await fetch(api)).status, 200, 'admin UI is served');
        const admin = (await request('/api/login', { username: 'v2-local', password })).access_token;
        const created = await request(
            '/api/bots',
            { handle: `local-v2-${randomUUID().slice(0, 8)}`, endpoint: bot.url, schemaVersion: '1.0' },
            admin
        );
        const credential = await request(`/api/bots/${created.id}/credentials`, { description: 'local smoke' }, admin);
        const access = await request('/oauth2/v2.0/token', {
            grant_type: 'client_credentials',
            client_id: credential.secretId,
            client_secret: credential.secret
        });
        bot.setToken(access.access_token);
        const site = await request(`/api/bots/${created.id}/webchat`, { name: 'local-v2' }, admin);
        const direct = await request('/v3/directline/tokens/generate', { user: { id: 'local-user' } }, site.secret1);
        const conv = await request('/v3/directline/conversations', { user: { id: 'local-user' } }, direct.token);
        const replies = [];
        let replyReceivedAt;
        ws = new WebSocket(conv.streamUrl);
        ws.on('error', () => undefined);
        ws.on('message', raw => {
            const incoming = JSON.parse(raw).activities.filter(a => a.replyToId);
            if (incoming.length && !replyReceivedAt) replyReceivedAt = Date.now();
            replies.push(...incoming);
        });
        await new Promise((resolve, reject) => {
            ws.once('open', resolve);
            ws.once('error', reject);
        });
        bot.configure({ ackMs: 4500, replyMs: 0 });
        const started = Date.now();
        const pendingSend = request(
            `/v3/directline/conversations/${conv.conversationId}/activities`,
            { type: 'message', text: 'hello', from: { id: 'local-user' } },
            conv.token
        );
        if (supervised) {
            const sampleDeadline = Date.now() + 3000;
            let sample;
            do {
                await sleep(50);
                const response = await fetch(api + '/health/load');
                assert.equal(response.status, 200);
                sample = await response.json();
            } while (!sample.roles?.worker?.worker?.activeBotRequests && Date.now() < sampleDeadline);
            assert.equal(sample.scope, 'pod');
            assert.equal(sample.status, 'full');
            assert.equal(sample.sockets, 1);
            assert.equal(sample.roles.api.waitingSends, 1);
            assert.equal(sample.roles.worker.worker.activeBotRequests, 1);
            assert.equal(sample.global.dispatch.pending, 1);
            assert.equal((await fetch(api + '/health/ready')).status, 200, 'full is ready, not unhealthy');
            assert.equal((await fetch(api + '/health/admission')).status, 503);
            assert.match(await (await fetch(api + '/health/metrics')).text(), /obf_stack_load_percent 100/);
        }
        const accepted = await pendingSend;
        const postMs = Date.now() - started;
        assert(postMs >= 4500);
        assert.deepEqual(Object.keys(accepted), ['id']);
        const deadline = Date.now() + 15000;
        while (!replies.some(r => r.replyToId === accepted.id)) {
            assert(Date.now() < deadline, 'reply deadline');
            await sleep(50);
        }
        bot.configure({ status: 500, noReply: true });
        const failed = await fetch(`${api}/v3/directline/conversations/${conv.conversationId}/activities`, {
            method: 'POST',
            headers: { authorization: `Bearer ${conv.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'message', text: 'hello', from: { id: 'local-user' } })
        });
        assert.equal(failed.status, 502);
        const error = await failed.json();
        assert.deepEqual(error, {
            error: { code: 'BotError', message: 'Failed to send activity: bot returned an error' }
        });
        bot.configure({ ackMs: 300 });
        const multipart = new FormData();
        multipart.append(
            'activity',
            new Blob([JSON.stringify({ type: 'message', text: 'hello', from: { id: 'local-user' } })], {
                type: 'application/vnd.microsoft.activity'
            }),
            'activity.json'
        );
        const uploadStarted = Date.now();
        const upload = await fetch(
            `${api}/v3/directline/conversations/${conv.conversationId}/upload?userId=local-user`,
            {
                method: 'POST',
                headers: { authorization: `Bearer ${conv.token}` },
                body: multipart
            }
        );
        assert.equal(upload.status, 200);
        assert.deepEqual(Object.keys(await upload.json()), ['id']);
        assert(Date.now() - uploadStarted >= 300);
        let sdkVerified = false;
        if (supervised && ws.readyState === WebSocket.OPEN) {
            await new Promise(resolve => {
                ws.once('close', resolve);
                ws.close();
            });
        }
        if (process.env.OBF_TEST_DIRECTLINE_MODULE_DIR) {
            const requireClient = require('node:module').createRequire(
                `${process.env.OBF_TEST_DIRECTLINE_MODULE_DIR}/package.json`
            );
            const { DirectLine } = requireClient('./lib/directLine');
            const { Observable } = requireClient('rxjs/Observable');
            const sdkResponses = [];
            const ajax = options =>
                Observable.create(observer => {
                    const controller = new AbortController();
                    fetch(options.url, {
                        method: options.method || 'GET',
                        headers: options.headers,
                        signal: controller.signal,
                        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) })
                    })
                        .then(async response => {
                            const body = await response.json();
                            sdkResponses.push({ status: response.status, body });
                            if (!response.ok)
                                throw Object.assign(new Error(`HTTP ${response.status}`), {
                                    status: response.status,
                                    response: body
                                });
                            observer.next({ response: body, status: response.status });
                            observer.complete();
                        })
                        .catch(error => observer.error(error));
                    return () => controller.abort();
                });
            const client = new DirectLine({
                token: conv.token,
                conversationId: conv.conversationId,
                domain: `${api}/v3/directline`,
                webSocket: true,
                timeout: 10000,
                ajax,
                WebSocket
            });
            const received = [];
            const subscription = client.activity$.subscribe(activity => received.push(activity));
            try {
                const send = () =>
                    new Promise((resolve, reject) =>
                        client
                            .postActivity({ type: 'message', text: 'hello', from: { id: 'local-user' } })
                            .subscribe(resolve, reject)
                    );
                const sdkStart = Date.now(),
                    id = await send();
                assert.equal(typeof id, 'string');
                assert(Date.now() - sdkStart >= 300);
                const replyDeadline = Date.now() + 3000;
                while (!received.some(activity => activity.replyToId === id)) {
                    assert(Date.now() < replyDeadline, 'SDK reply deadline');
                    await sleep(20);
                }
                bot.configure({ status: 500, noReply: true });
                // DirectLineJS deliberately maps server errors to its existing "retry" sentinel.
                assert.equal(await send(), 'retry');
                assert.equal(sdkResponses.at(-1).status, 502);
                assert.equal(sdkResponses.at(-1).body.error.code, 'BotError');
                sdkVerified = true;
            } finally {
                subscription.unsubscribe();
                client.end();
            }
        }
        let stackLifecycleVerified = false;
        if (supervised) {
            const worker = supervisorEvents.find(e => e.event === 'child_started' && e.role === 'worker');
            assert(worker?.pid, 'supervisor reports worker startup');
            const signalWorker = signal => {
                if (containerName)
                    execFileSync('docker', [
                        'exec',
                        containerName,
                        'node',
                        '-e',
                        `process.kill(${Number(worker.pid)}, '${signal}')`
                    ]);
                else process.kill(worker.pid, signal);
            };
            signalWorker('SIGSTOP');
            try {
                assert.equal((await fetch(api + '/health/live')).status, 503, 'hung role fails stack liveness');
                assert.equal((await fetch(api + '/health/ready')).status, 503);
                const response = await fetch(api + '/health/load');
                assert.equal(response.status, 200);
                const sample = await response.json();
                assert.equal(sample.metricsAvailable, false);
                assert.equal(sample.loadPercent, null, 'unavailable worker is not idle');
            } finally {
                signalWorker('SIGCONT');
            }
            const readyDeadline = Date.now() + 15000;
            while (!(await fetch(api + '/health/ready')).ok) {
                assert(Date.now() < readyDeadline);
                await sleep(100);
            }
            bot.configure({ ackMs: 2000, replyMs: 0, status: 200, noReply: false });
            const lastSend = request(
                `/v3/directline/conversations/${conv.conversationId}/activities`,
                { type: 'message', text: 'drain', from: { id: 'local-user' } },
                conv.token
            );
            await sleep(300);
            const ended = new Promise(resolve => launcherChild.once('exit', code => resolve(code)));
            if (containerName) execFileSync('docker', ['kill', '--signal=TERM', containerName]);
            else launcherChild.kill('SIGTERM');
            assert((await lastSend).id, 'in-flight send acknowledges during drain');
            assert.equal(await ended, 0, 'graceful stack shutdown');
            stackLifecycleVerified = true;
        }
        const result = {
            version: '2.0.0',
            fullApi: true,
            postgres: true,
            realCredentialExchange: true,
            postMs,
            replyMs: replyReceivedAt - started,
            response: accepted,
            botFailure: { status: failed.status, body: error },
            multipartStatus: upload.status,
            sdkVerified,
            stackLifecycleVerified,
            dockerImage: process.env.TEST_DOCKER_IMAGE || null,
            npmStartProd: !!process.env.TEST_DOCKER_NPM,
            callbackErrors: events.filter(e => e.event === 'bot_callback_error').length
        };
        fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(result, null, 2));
        console.log(JSON.stringify(result));
    } finally {
        if (containerName) {
            try {
                execFileSync('docker', ['stop', '-t', '25', containerName], { stdio: 'ignore' });
            } catch {}
        }
        if (containerEnvFile) fs.rmSync(containerEnvFile, { force: true });
        ws?.terminate();
        await bot.close();
        await Promise.all(
            children.map(
                child =>
                    new Promise(resolve => {
                        if (child.exitCode !== null || child.signalCode !== null) return resolve();
                        const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
                        child.once('exit', () => {
                            clearTimeout(timer);
                            resolve();
                        });
                        child.kill('SIGTERM');
                    })
            )
        );
        await testKafka?.close();
    }
}
main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
