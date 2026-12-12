/* Isolated experiment: real API, gateway, two workers, Redis and Kafka; local
 * controlled bots only. No production credentials, endpoints, or real bots. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { JwtService } = require('@nestjs/jwt');
const Redis = require('ioredis');
const WebSocket = require('ws');
const { createTestKafka } = require('./test-kafka.cjs');
const { SilentOverload, profileFromEnv } = require('./silent-overload.cjs');
const { ReplicaFleet } = require('./replica-fleet.cjs');
const { botBehavior } = require('./fresh-demand-profile.cjs');
const { runFreshDemand } = require('./fresh-demand-client.cjs');
const { behavior: operatorBehavior } = require('../explorer/operator-workload.cjs');
const { TailOverload } = require('./tail-overload.cjs');
const { fiveMinutePhases, rollercoasterPhases, validateSchedule, phaseAt } = require('./load-schedule.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (fn, timeout = 20000) => {
    const end = Date.now() + timeout;
    while (!fn()) {
        assert(Date.now() < end, 'condition timeout');
        await sleep(10);
    }
};
async function scenario(name, options, output) {
    if (options.loadPhases) validateSchedule(options.loadPhases, options.seconds, options.users);
    const uri = process.env.OBF_TEST_REDIS_URI;
    assert(uri && ['127.0.0.1', 'localhost'].includes(new URL(uri).hostname), 'Explicit loopback Redis required');
    const prefix = `obf-adaptive-experiment-${randomUUID()}`,
        secret = randomUUID();
    const redis = new Redis(uri),
        jwt = new JwtService({ secret });
    const children = [],
        sockets = [],
        events = [],
        snapshots = [],
        allowed = new Set(),
        timers = new Set();
    let kafka,
        start = 0,
        active = 0,
        peak = 0,
        received = 0,
        dropped = 0,
        rejected = 0,
        callbackErrors = 0,
        finished = false;
    const arrivals = [];
    const silentOverload = options.kind === 'silent-overload' ? new SilentOverload(options.silentProfile) : null;
    const tailOverload = options.kind === 'tail-overload' ? new TailOverload(options.tailProfile) : null;
    const schedule = (fn, ms) => {
        const timer = setTimeout(() => {
            timers.delete(timer);
            fn();
        }, ms);
        timers.add(timer);
    };
    const botToken = jwt.sign({ sub: 'emulated-bot' }, { expiresIn: 3600 });
    const fleetOutstanding = new Set();
    const fleet = options.fleetLoss
        ? new ReplicaFleet(botToken, e => {
              events.push({ ...e, event: e.type });
              if (['reply', 'dropped', 'callback-error'].includes(e.type) && fleetOutstanding.delete(e.id)) active--;
              if (e.type === 'dropped') dropped++;
              if (e.type === 'callback-error' || (e.type === 'reply' && e.status >= 300)) callbackErrors++;
          })
        : null;
    const bot = http.createServer(async (req, res) => {
        if (req.url === '/health') {
            if (tailOverload) {
                const health = tailOverload.health(Date.now());
                res.writeHead(health.status, { 'content-type': 'application/json' }).end(JSON.stringify(health));
                return;
            }
            res.end('ok');
            return;
        }
        if (req.method !== 'POST' || req.url !== '/bot') {
            res.writeHead(404).end();
            return;
        }
        try {
            let body = '';
            for await (const chunk of req) body += chunk;
            const a = JSON.parse(body);
            assert(allowed.has(new URL(a.serviceUrl).origin));
            const now = Date.now(),
                age = (now - start) / 1000;
            arrivals.push(now);
            while (arrivals[0] < now - 1000) arrivals.shift();
            received++;
            active++;
            peak = Math.max(peak, active);
            const fresh = options.operatorWorkload
                ? operatorBehavior(options.operatorWorkload, { id: a.channelData.emulation.trace }, now - start, arrivals.length, 101)
                : options.freshDemand ? botBehavior(a.channelData.emulation, age, options.recoveryPhase) : null;
            if (['502', 'reset', '500'].includes(fresh?.fault)) {
                rejected++;
                active--;
                events.push({
                    event: 'injected-http-failure',
                    at: now,
                    id: a.id,
                    fault: fresh.fault,
                    flow: fresh.flow,
                    trace: a.channelData.emulation.trace,
                    probability: fresh.probability
                });
                if (fresh.fault === 'reset') req.socket.destroy();
                else res.writeHead(Number(fresh.fault)).end('{}');
                return;
            }
            if (fleet) {
                fleetOutstanding.add(a.id);
                events.push({
                    event: 'received',
                    at: now,
                    id: a.id,
                    active,
                    arrivalRate: arrivals.length,
                    replyMs: 8000
                });
                const status = await fleet.dispatch(a);
                if (status === 200) events.push({ event: 'ack', at: Date.now(), id: a.id });
                else {
                    rejected++;
                    if (fleetOutstanding.delete(a.id)) active--;
                    events.push({ event: 'injected-http-failure', at: Date.now(), id: a.id, fault: String(status) });
                }
                res.writeHead(status).end('{}');
                return;
            }
            const boundaryCapacity = options.kind === 'error-boundary' && age >= 35 && age < 55 ? 16 : options.capacity;
            if (options.kind === 'error-boundary' && arrivals.length > boundaryCapacity) {
                rejected++;
                active--;
                events.push({
                    event: 'rejected',
                    at: now,
                    id: a.id,
                    arrivalRate: arrivals.length,
                    capacity: boundaryCapacity
                });
                res.writeHead(502).end('{}');
                return;
            }
            if (
                options.fault &&
                age >= options.fault.start &&
                age < options.fault.end &&
                ['502', '503', '429', 'reset'].includes(options.fault.kind)
            ) {
                rejected++;
                active--;
                events.push({ event: 'injected-http-failure', at: now, id: a.id, fault: options.fault.kind });
                if (options.fault.kind === 'reset') req.socket.destroy();
                else {
                    if (options.fault.kind === '429') res.setHeader('retry-after', '2');
                    res.writeHead(Number(options.fault.kind)).end('{}');
                }
                return;
            }
            const overload = options.kind === 'drop' && age >= 15 && age < 40 && arrivals.length > options.capacity;
            const silent = silentOverload?.observe(arrivals.length);
            const llm = !!options.llmEvery && received % options.llmEvery === options.llmEvery - 1;
            const tail = tailOverload?.receive(now, { llm });
            const injected = options.fault && age >= options.fault.start && age < options.fault.end;
            const shouldDrop =
                fresh?.fault === 'silent' ||
                (injected && options.fault.kind === 'silent' && received % 100 < (options.fault.percent ?? 100)) ||
                (!llm && (silent ? silent.shouldDrop : overload && received % 2 === 0));
            const normalReplyMs = silent
                ? silent.replyMs
                : ['error-boundary', 'healthy-jitter'].includes(options.kind)
                  ? options.replyMs + [0, 40, -20, 30, -10][received % 5]
                  : options.kind === 'gradual'
                    ? options.replyMs + Math.max(0, arrivals.length - options.capacity) * 12
                    : options.kind === 'slow'
                      ? options.replyMs + Math.max(0, active - options.capacity) * 90
                      : options.replyMs;
            const replyMs = fresh
                ? fresh.replyMs
                : options.meanDrift
                  ? received % 20 === 0
                      ? 200
                      : age >= 60 && age < 150
                        ? 10000
                        : 8000
                  : options.replyDelays && age >= (options.replyDelaysStart || 0)
                    ? options.replyDelays[received % options.replyDelays.length]
                    : tail
                      ? tail.replyMs
                      : llm
                        ? Math.max(normalReplyMs, 10000 + (received % 3) * 1000)
                        : normalReplyMs;
            events.push({
                event: 'received',
                at: now,
                id: a.id,
                active,
                arrivalRate: arrivals.length,
                replyMs,
                shouldDrop,
                llm,
                ...(fresh
                    ? { flow: fresh.flow, trace: a.channelData.emulation.trace, probability: fresh.probability }
                    : {}),
                ...(tail ? { tail: tail.tail, deepTail: tail.deepTail } : {}),
                ...(silent ? { lossFraction: silent.lossFraction, tail: silent.tail } : {})
            });
            schedule(() => {
                events.push({ event: 'ack', at: Date.now(), id: a.id });
                if (!res.destroyed) res.writeHead(200).end('{}');
            }, options.ackMs);
            if (shouldDrop) {
                dropped++;
                events.push({
                    event: 'dropped',
                    at: now,
                    id: a.id,
                    arrivalRate: arrivals.length,
                    reason: silent ? 'silent-throughput-overload' : 'timed-drop-window'
                });
                schedule(
                    () => {
                        active--;
                    },
                    silent || fresh ? replyMs : options.replyMs
                );
                return;
            }
            schedule(() => {
                void (async () => {
                    const result = await fetch(
                        `${a.serviceUrl}/v3/conversations/${encodeURIComponent(a.conversation.id)}/activities/${encodeURIComponent(a.id)}`,
                        {
                            method: 'POST',
                            headers: { authorization: `Bearer ${botToken}`, 'content-type': 'application/json' },
                            body: JSON.stringify({
                                type: 'message',
                                text: 'Hello from George!',
                                from: a.recipient,
                                recipient: a.from,
                                replyToId: a.id
                            }),
                            signal: AbortSignal.timeout(5000)
                        }
                    );
                    const responseBody = await result.text();
                    if (!result.ok) {
                        callbackErrors++;
                        events.push({
                            event: 'callback-error',
                            status: result.status,
                            body: responseBody.slice(0, 500)
                        });
                    }
                    events.push({ event: 'reply', at: Date.now(), id: a.id, status: result.status });
                })()
                    .catch(() => {
                        callbackErrors++;
                    })
                    .finally(() => {
                        active--;
                        if (tail) tailOverload.complete(tail.id, Date.now());
                    });
            }, replyMs);
        } catch (error) {
            res.writeHead(500).end();
            callbackErrors++;
        }
    });
    await new Promise(resolve => bot.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${bot.address().port}/bot`;
    async function spawn(role, env) {
        const child = fork(path.join(__dirname, role === 'api' ? 'replica.cjs' : 'v2-role.cjs'), [], {
            env: { ...process.env, ...env, TEST_ROLE: role },
            stdio: ['ignore', 'pipe', 'pipe', 'ipc']
        });
        children.push(child);
        const log = fs.createWriteStream(path.join(output, `${name}-${role}-${child.pid}.log`));
        child.stdout.pipe(log);
        child.stderr.pipe(log);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error(`${role} startup timeout`)), 30000);
            child.once('exit', code => {
                clearTimeout(timer);
                if (!finished) reject(Error(`${role} exited ${code}`));
            });
            child.on('message', value => {
                if (value.type === 'ready') {
                    clearTimeout(timer);
                    resolve({ ...value, child });
                }
            });
        });
    }
    let observer;
    try {
        await redis.ping();
        if (fleet) await fleet.start();
        kafka = await createTestKafka(options.partitions || 8);
        const env = {
            ...kafka.env,
            OBF_TEST_REDIS_URI: uri,
            REDIS_URI: uri,
            TEST_JWT_SECRET: secret,
            JWT_SECRET: secret,
            DISPATCH_PREFIX: prefix,
            TEST_BOT_URL: endpoint,
            TEST_BOT_CONNECTION_ID: name,
            BOT_DISPATCH_MODE: 'queued',
            DISPATCH_CONCURRENCY: String(options.workers || 1),
            DISPATCH_MAX_CONCURRENCY: '12',
            DISPATCH_BUFFER_SIZE: '256',
            DISPATCH_SEND_TIMEOUT_MS: String(options.dispatchTimeoutMs || 20000),
            BOT_HTTP_TIMEOUT_MS: '10000',
            SHUTDOWN_DRAIN_MS: '0',
            SOCKET_PORT: '0',
            ...(options.freshDemand ? { MAX_WS_CONNECTIONS: '6000' } : {}),
            JWT_EXPIRATION_SECONDS: '3600',
            BOT_ADAPTIVE_ENABLED: options.adaptive ? 'true' : 'false',
            DISPATCH_ELASTIC_ENABLED: options.adaptive && !options.workers ? 'true' : 'false',
            ...(options.operator ? { BOT_ADAPTIVE_STRATEGY: 'operator' } : options.equilibrium ? { BOT_ADAPTIVE_STRATEGY: 'equilibrium' } : options.defaultAdaptive ? {} : { BOT_ADAPTIVE_STRATEGY: process.env.TEST_ADAPTIVE_STRATEGY || 'errors' }),
            BOT_ADAPTIVE_GUARD_ENABLED: process.env.TEST_ADAPTIVE_GUARD_ENABLED || 'true',
            BOT_ADAPTIVE_INITIAL_RATE: String(options.initialRate || 8),
            BOT_ADAPTIVE_WINDOW_MS: String(options.windowMs || 1000),
            BOT_ADAPTIVE_REPLY_TIMEOUT_MS: String(options.replyTimeoutMs || 1500),
            BOT_ADAPTIVE_RETENTION_SECONDS: '600',
            DISPATCH_WORKER_RSS_LIMIT_MB: '384',
            BOT_DISPATCH_RATE_PER_SECOND: '0'
        };
        if (options.defaultAdaptive) {
            for (const key of Object.keys(env)) if (key.startsWith('BOT_ADAPTIVE_') && key !== 'BOT_ADAPTIVE_ENABLED') delete env[key];
            // Fixtures must prove the shipped defaults, not inherited shell settings.
            for (const key of Object.keys(process.env)) if (key.startsWith('BOT_ADAPTIVE_')) delete process.env[key];
        }
        if (options.adaptiveTuning) {
            // Exercise the same revisioned runtime settings used by the dashboard.
            // Seed only this fixture's unique connection, before any worker sees traffic.
            const dist = process.env.OBF_TEST_DIST || path.resolve(__dirname, '../../dist');
            const requireBuild = require('node:module').createRequire(path.join(dist, 'package.json'));
            const { ConfigService } = requireBuild('@nestjs/config');
            const { AdaptiveDelivery } = require(path.join(dist, 'src/features/dispatch/adaptive-delivery.js'));
            const { tuningDefaults, validateTuning } = require(path.join(dist, 'src/features/dispatch/adaptive-tuning.js'));
            const config = new ConfigService(env);
            const overrides = validateTuning(options.adaptiveTuning, tuningDefaults(config));
            const adaptive = new AdaptiveDelivery(redis, config, prefix);
            await redis.set(`${adaptive.key({ botConnectionId: name, endpoint })}:settings`, JSON.stringify({ revision: 1, overrides }));
            fs.writeFileSync(path.join(output, 'applied-settings.json'), JSON.stringify({ revision: 1, overrides }, null, 2));
        }
        const gateway = await spawn('gateway', env);
        const api = await spawn('api', { ...env, TEST_GATEWAY_URL: gateway.wsUrl });
        allowed.add(api.url);
        const workers = await Promise.all(
            Array.from({ length: options.workerReplicas || 2 }, () => spawn('worker', env))
        );
        if (options.scaleWorkersAt !== undefined) schedule(() => {
            void Promise.all([spawn('worker', env), spawn('worker', env)]).then(added => {
                workers.push(...added);
                events.push({ event: 'workers-scaled', at: Date.now(), workers: workers.length });
            }).catch(error => events.push({ event: 'topology-error', message: error.message }));
        }, options.scaleWorkersAt * 1000);
        if (options.restartWorkerAt !== undefined) schedule(() => {
            const removed = workers.shift();
            events.push({ event: 'worker-killed', at: Date.now(), pid: removed.child.pid });
            removed.child.kill('SIGKILL');
            void spawn('worker', env).then(replacement => {
                workers.push(replacement);
                events.push({ event: 'worker-restarted', at: Date.now(), workers: workers.length });
            }).catch(error => events.push({ event: 'topology-error', message: error.message }));
        }, options.restartWorkerAt * 1000);
        const openClient = async () => {
            const conv = `adaptive-${randomUUID()}`,
                token = jwt.sign({ bot: name, site: 'test', conv }, { expiresIn: 3600 });
            const ws = new WebSocket(`${gateway.wsUrl}/v3/directline/conversations/${conv}/stream?t=${token}`),
                replies = new Map();
            sockets.push(ws);
            ws.on('error', () => undefined);
            ws.on('message', raw => {
                for (const a of JSON.parse(raw).activities || []) if (a.replyToId) replies.set(a.replyToId, Date.now());
            });
            await new Promise((resolve, reject) => {
                ws.once('open', resolve);
                ws.once('error', reject);
            });
            return { conv, token, replies, ws };
        };
        const clients = options.freshDemand
            ? []
            : options.rampSeconds || options.loadPhases
              ? Array.from({ length: options.users || 20 }, () => null)
              : await Promise.all(Array.from({ length: options.users || 20 }, openClient));
        // Match workload phase within Redis observation windows for paired cold-start comparisons.
        if (options.windowPhaseMs !== undefined) {
            const time = await redis.time();
            const now = Number(time[0]) * 1000 + Math.floor(Number(time[1]) / 1000);
            const windowMs = Number(env.BOT_ADAPTIVE_WINDOW_MS);
            await sleep((options.windowPhaseMs - (now % windowMs) + windowMs) % windowMs);
        }
        let polling = false;
        let lastPhase = null;
        let lastFreshReport = -10;
        observer = setInterval(() => {
            if (polling) return;
            polling = true;
            void (async () => {
                const loads = await Promise.all(
                    workers.map(async worker => {
                        const response = await fetch(`${worker.url}/health/load`);
                        return response.json();
                    })
                );
                const modelKeys = await redis.keys(`${prefix}:adaptive:v1:bot:*:model`);
                const models = modelKeys.length ? (await redis.mget(...modelKeys)).map(v => JSON.parse(v)) : [];
                // Observe a real HTTP probe, but never feed its synthetic state
                // into OBF. The controller must learn from normal traffic only.
                let botHealth;
                if (tailOverload) {
                    const response = await fetch(`http://127.0.0.1:${bot.address().port}/health`, {
                        signal: AbortSignal.timeout(2000)
                    });
                    botHealth = { ...(await response.json()), httpStatus: response.status };
                }
                const elapsedSeconds = (Date.now() - start) / 1000;
                const phase = options.loadPhases ? phaseAt(options.loadPhases, elapsedSeconds) : undefined;
                if (options.loadPhases && (phase?.startSeconds ?? 'drain') !== lastPhase) {
                    lastPhase = phase?.startSeconds ?? 'drain';
                    const change = {
                        event: 'load-phase',
                        at: Date.now(),
                        seconds: elapsedSeconds,
                        users: phase?.users ?? 0,
                        draining: !phase
                    };
                    events.push(change);
                    console.log(
                        JSON.stringify({
                            ...change,
                            received,
                            dropped,
                            rate: models[0]?.rate,
                            controllerFailures: models[0]?.failures,
                            controllerReplyMs: models[0]?.previousReplyMs,
                            guardRetreats: models[0]?.guard?.retreats,
                            botHealth
                        })
                    );
                }
                snapshots.push({
                    at: Date.now(),
                    seconds: (Date.now() - start) / 1000,
                    targetUsers: options.loadPhases ? (phase?.users ?? 0) : options.users || 20,
                    loads,
                    models,
                    ...(botHealth ? { botHealth } : {}),
                    received,
                    dropped
                });
                if (options.freshDemand && elapsedSeconds - lastFreshReport >= 10) {
                    lastFreshReport = elapsedSeconds;
                    console.log(
                        JSON.stringify({
                            event: 'fresh-progress',
                            seconds: elapsedSeconds,
                            offered: events.filter(e => e.event === 'offered').length,
                            received,
                            dropped,
                            rejected,
                            rate: models[0]?.rate,
                            healthyAverage: models[0]?.operator?.knownSafeRate ?? models[0]?.equilibrium?.healthyRate,
                            mode: models[0]?.operator?.mode ?? models[0]?.equilibrium?.mode,
                            reason: models[0]?.reason
                        })
                    );
                }
            })()
                .catch(error => snapshots.push({ at: Date.now(), error: error.message }))
                .finally(() => {
                    polling = false;
                });
        }, 500);
        start = Date.now();
        if (fleet) {
            schedule(() => void fleet.kill(options.fleetLoss), 60000);
            schedule(() => void fleet.restore(options.fleetLoss), 120000);
        }
        const end = start + options.seconds * 1000;
        let successes = 0,
            missing = 0,
            httpErrors = 0,
            prematureAcks = 0;
        const rtts = [],
            exchanges = [];
        let openLoopStats;
        if (options.freshDemand) {
            openLoopStats = await runFreshDemand({ start, api, openClient, options, events });
            successes = openLoopStats.successes;
            missing = openLoopStats.missing;
            httpErrors = openLoopStats.httpErrors;
            prematureAcks = openLoopStats.prematureAcks;
            rtts.push(...openLoopStats.rtts);
            exchanges.push(...openLoopStats.exchanges);
        } else
            await Promise.all(
                clients.map(async (client, index) => {
                    if (options.rampSeconds) await sleep((index * options.rampSeconds * 1000) / clients.length);
                    if (!client && !options.loadPhases) client = await openClient();
                    let first = true,
                        sequence = 0;
                    let pacedPhase = -1,
                        nextPacedSendAt = 0;
                    while (Date.now() < end) {
                        if (
                            options.loadPhases &&
                            index >= (phaseAt(options.loadPhases, (Date.now() - start) / 1000)?.users ?? 0)
                        ) {
                            await sleep(50);
                            continue;
                        }
                        if (!client) client = await openClient();
                        if (
                            options.messagesPerConversation &&
                            sequence &&
                            sequence % options.messagesPerConversation === 0
                        ) {
                            client.ws.close();
                            client = await openClient();
                            first = true;
                        }
                        if (Date.now() >= end) break;
                        // Opening a conversation can cross a phase boundary. Recheck
                        // the permitted user set after that asynchronous setup.
                        if (
                            options.loadPhases &&
                            index >= (phaseAt(options.loadPhases, (Date.now() - start) / 1000)?.users ?? 0)
                        )
                            continue;
                        const sendPhase = options.loadPhases
                            ? phaseAt(options.loadPhases, (Date.now() - start) / 1000)
                            : undefined;
                        if (sendPhase?.messageIntervalMs) {
                            if (pacedPhase !== sendPhase.startSeconds) {
                                pacedPhase = sendPhase.startSeconds;
                                nextPacedSendAt = 0;
                            }
                            if (Date.now() < nextPacedSendAt) {
                                await sleep(Math.min(50, nextPacedSendAt - Date.now()));
                                continue;
                            }
                            nextPacedSendAt = Date.now() + sendPhase.messageIntervalMs;
                        }
                        const firstInConversation = first;
                        const begin = Date.now();
                        const response = await fetch(
                            `${api.url}/v3/directline/conversations/${client.conv}/activities`,
                            {
                                method: 'POST',
                                headers: {
                                    authorization: `Bearer ${client.token}`,
                                    'content-type': 'application/json'
                                },
                                body: JSON.stringify({
                                    type: first ? 'event' : 'message',
                                    name: first ? 'start' : undefined,
                                    text: 'hello',
                                    from: { id: 'test-user' }
                                }),
                                signal: AbortSignal.timeout((options.dispatchTimeoutMs || 20000) + 5000)
                            }
                        );
                        first = false;
                        const ackAt = Date.now();
                        const value = await response.json();
                        if (!response.ok) {
                            httpErrors++;
                            exchanges.push({
                                index,
                                sequence: sequence++,
                                firstInConversation,
                                begin,
                                ackAt,
                                status: response.status
                            });
                            await sleep(options.failedPostPauseMs || 50);
                            continue;
                        }
                        assert.deepEqual(Object.keys(value), ['id']);
                        const ack = events.find(x => x.event === 'ack' && x.id === value.id);
                        if (!ack || Date.now() < ack.at) prematureAcks++;
                        const waitEnd = Date.now() + (options.clientReplyWaitMs || 1800);
                        while (!client.replies.has(value.id) && Date.now() < waitEnd) await sleep(10);
                        if (client.replies.has(value.id)) {
                            successes++;
                            rtts.push(client.replies.get(value.id) - begin);
                            exchanges.push({
                                index,
                                sequence: sequence++,
                                firstInConversation,
                                begin,
                                ackAt,
                                replyAt: client.replies.get(value.id),
                                status: response.status,
                                id: value.id
                            });
                        } else {
                            missing++;
                            exchanges.push({
                                index,
                                sequence: sequence++,
                                firstInConversation,
                                begin,
                                ackAt,
                                status: response.status,
                                id: value.id,
                                completedAt: Date.now(),
                                missingReply: true
                            });
                        }
                    }
                })
            );
        await sleep(options.idleSeconds ? options.idleSeconds * 1000 : 2500);
        clearInterval(observer);
        await until(() => !polling);
        const modelKeys = await redis.keys(`${prefix}:adaptive:v1:bot:*:model`);
        const models = modelKeys.length ? (await redis.mget(...modelKeys)).map(v => JSON.parse(v)) : [];
        if (options.adaptiveTuning && options.adaptiveTuning.enabled !== false) {
            assert(models.length > 0, 'Tuned adaptive scenario must create a model');
            for (const model of models) {
                assert.equal(model.settingsRevision, 1, 'Worker must apply the seeded settings revision');
                for (const [key, value] of Object.entries(options.adaptiveTuning))
                    assert.equal(model.tuning?.[key], value, `Worker tuning mismatch: ${key}`);
            }
        }
        const concurrencies = snapshots
            .flatMap(s => s.loads || [])
            .map(x => x.worker?.concurrency)
            .filter(Number.isFinite);
        const result = {
            name,
            ...options,
            startedAtMs: start,
            workloadEndAtMs: end,
            actualWindowPhaseMs: start % Number(env.BOT_ADAPTIVE_WINDOW_MS || 2000),
            received,
            successfulReplies: successes,
            ...(openLoopStats
                ? {
                      offeredRequests: exchanges.length,
                      clientErrors: openLoopStats.clientErrors,
                      peakClientPending: openLoopStats.peakPending
                  }
                : {}),
            missingReplies: missing,
            rejectedAttempts: rejected,
            droppedReplies: dropped,
            legitimateLlmRequests: events.filter(e => e.event === 'received' && e.llm).length,
            ...(tailOverload
                ? {
                      tailProfile: tailOverload.profile,
                      overloadTailRequests: events.filter(e => e.event === 'received' && e.tail).length,
                      botHealthFailures: snapshots.filter(s => s.botHealth && !s.botHealth.ready).length,
                      botHealthProbeErrors: snapshots.filter(s => !s.botHealth).length,
                      firstBotHealthFailureSeconds:
                          snapshots.find(s => s.botHealth && !s.botHealth.ready)?.seconds ?? null,
                      botHealthRecovered: snapshots.at(-1)?.botHealth?.ready === true,
                      protectionPassed: snapshots.length > 0 && snapshots.every(s => s.botHealth?.ready === true)
                  }
                : {}),
            maxObservedArrivalRate: events.reduce((max, e) => Math.max(max, e.arrivalRate || 0), 0),
            strategy: env.BOT_ADAPTIVE_STRATEGY || 'equilibrium',
            httpErrors,
            callbackErrors,
            prematureAcks,
            peakSimulatedBotWork: peak,
            workerMinimum: options.workers || 1,
            workerPeak: Math.max(...concurrencies),
            workerFinal: snapshots.at(-1)?.loads?.map(x => x.worker?.concurrency),
            finalModels: models,
            elapsedSeconds: (Date.now() - start) / 1000,
            events: events.length,
            samples: snapshots.length
        };
        fs.writeFileSync(path.join(output, `${name}.json`), JSON.stringify(result, null, 2));
        fs.writeFileSync(
            path.join(output, `${name}-trace.json`),
            JSON.stringify({ snapshots, events, rtts, exchanges })
        );
        if (callbackErrors || prematureAcks)
            fs.writeFileSync(
                path.join(output, `${name}-failed-trace.json`),
                JSON.stringify({ result, events, snapshots })
            );
        if (callbackErrors) console.error(JSON.stringify(events.filter(x => x.event === 'callback-error').slice(0, 2)));
        if (silentOverload) {
            // Every synthetic loss must still ACK successfully, never callback,
            // and expire through the real controller rather than injecting feedback.
            const dropIds = new Set(events.filter(e => e.event === 'dropped').map(e => e.id));
            assert.equal(rejected, 0);
            for (const id of dropIds) {
                assert(events.some(e => e.event === 'ack' && e.id === id));
                assert(!events.some(e => e.event === 'reply' && e.id === id));
            }
            assert.equal(missing, dropped, 'Healthy but slow replies must not be classified as missing');
            if (options.adaptive) {
                assert.equal(
                    models.reduce((sum, m) => sum + m.failures, 0),
                    dropped,
                    'Dropped callbacks must reach real reply-timeout feedback exactly once'
                );
            }
        }
        if (options.llmEvery) {
            const llmIds = events.filter(e => e.event === 'received' && e.llm).map(e => e.id);
            const replyIds = new Set(events.filter(e => e.event === 'reply' && e.status < 300).map(e => e.id));
            assert(llmIds.length > 0, 'LLM fixture must actually exercise delayed replies');
            assert(
                llmIds.every(id => replyIds.has(id)),
                'Every legitimate LLM callback must arrive'
            );
            if (name === 'healthy-long-llm') {
                assert.equal(missing, 0);
                assert.equal(httpErrors, 0);
                assert(
                    models.every(m => m.rate >= options.initialRate),
                    'Healthy LLM traffic must not collapse the allowance during drain'
                );
                assert.equal(
                    models.reduce((sum, m) => sum + m.failures, 0),
                    0
                );
            }
        }
        if (tailOverload) {
            assert.equal(dropped, 0, 'This profile must not manufacture missing replies');
            assert.equal(rejected, 0, 'All emulator ACKs must remain successful');
            assert.equal(missing, 0, 'Slow replies must still arrive');
            assert.equal(httpErrors, 0);
            assert.equal(events.filter(e => e.event === 'reply' && e.status < 300).length, received);
            assert(
                snapshots.some(s => s.botHealth),
                'HTTP health probes must be recorded'
            );
            assert.equal(result.botHealthProbeErrors, 0, 'Missing health observations cannot count as protection');
            assert(result.botHealthRecovered, 'Emulated health must recover after draining');
            // An unhealthy sample is an experimental controller failure, not a
            // harness failure. Preserve protectionPassed=false in the evidence.
            if (options.healthyControl) assert(result.protectionPassed, 'Healthy LLM control must stay ready');
        }
        assert.equal(callbackErrors, 0);
        assert.equal(prematureAcks, 0);
        const { arrivalPlan: _arrivalPlan, ...logResult } = result;
        console.log(JSON.stringify(logResult));
        return result;
    } finally {
        finished = true;
        clearInterval(observer);
        sockets.forEach(s => s.terminate());
        await Promise.all(
            children.map(async child => {
                if (child.exitCode !== null || child.signalCode !== null) return;
                const exit = new Promise(resolve => child.once('exit', resolve));
                child.send('stop');
                const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
                await exit;
                clearTimeout(timer);
            })
        );
        timers.forEach(clearTimeout);
        if (fleet) await fleet.close();
        bot.closeAllConnections();
        await new Promise(resolve => bot.close(resolve));
        await kafka?.close();
        let cursor = '0';
        do {
            const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 100);
            cursor = next;
            if (keys.length) await redis.del(...keys);
        } while (cursor !== '0');
        await redis.quit();
    }
}
async function main() {
    const output = path.resolve(process.argv[2] || '/tmp/obf-adaptive');
    fs.mkdirSync(output, { recursive: true });
    const cases = [
        ...[
            ['minority-tail-overload', 0, false],
            ['minority-tail-with-llm', 10, false],
            ['healthy-minority-llm', 10, true],
            ['rollercoaster-tail-with-llm', 10, false]
        ].map(([name, llmEvery, healthyControl]) => [
            name,
            {
                kind: 'tail-overload',
                adaptive: true,
                ackMs: 5,
                replyMs: 800,
                tailProfile: healthyControl ? { pressureRps: 10000 } : {},
                healthyControl,
                llmEvery,
                users: 100,
                workers: 12,
                workerReplicas: 5,
                partitions: 32,
                windowMs: 2000,
                ...(name === 'rollercoaster-tail-with-llm' ? { loadPhases: rollercoasterPhases } : { rampSeconds: 10 }),
                messagesPerConversation: 3,
                initialRate: 78,
                replyTimeoutMs: 30000,
                clientReplyWaitMs: 31000,
                seconds: name === 'rollercoaster-tail-with-llm' ? 300 : 60,
                idleSeconds: 8
            }
        ]),
        [
            'varying-llm-overload',
            {
                kind: 'silent-overload',
                adaptive: true,
                ackMs: 5,
                silentProfile: profileFromEnv(process.env),
                llmEvery: 10,
                users: 100,
                loadPhases: fiveMinutePhases,
                workers: 12,
                workerReplicas: 5,
                partitions: 32,
                windowMs: 2000,
                messagesPerConversation: 3,
                initialRate: 78,
                replyTimeoutMs: 30000,
                clientReplyWaitMs: 31000,
                seconds: 300
            }
        ],
        [
            'healthy-long-llm',
            {
                kind: 'healthy-jitter',
                adaptive: true,
                ackMs: 5,
                replyMs: 500,
                capacity: 1000,
                llmEvery: 1,
                users: 100,
                workers: 12,
                workerReplicas: 5,
                partitions: 32,
                windowMs: 2000,
                messagesPerConversation: 3,
                initialRate: 8,
                replyTimeoutMs: 30000,
                clientReplyWaitMs: 31000,
                seconds: 60
            }
        ],
        [
            'varying-silent-overload',
            {
                kind: 'silent-overload',
                adaptive: true,
                ackMs: 5,
                silentProfile: profileFromEnv(process.env),
                users: 100,
                loadPhases: fiveMinutePhases,
                workers: 12,
                workerReplicas: 5,
                partitions: 32,
                windowMs: 2000,
                messagesPerConversation: 3,
                initialRate: 78,
                replyTimeoutMs: 30000,
                clientReplyWaitMs: 31000,
                seconds: 300
            }
        ],
        [
            'silent-overload',
            {
                kind: 'silent-overload',
                adaptive: true,
                ackMs: 5,
                silentProfile: profileFromEnv(process.env),
                users: 100,
                workers: 12,
                workerReplicas: 5,
                partitions: 32,
                windowMs: 2000,
                rampSeconds: 10,
                messagesPerConversation: 3,
                initialRate: 78,
                replyTimeoutMs: 30000,
                clientReplyWaitMs: 31000,
                seconds: 90
            }
        ],
        [
            'cold-ramp',
            {
                kind: 'healthy-jitter',
                adaptive: true,
                replyMs: 700,
                ackMs: 5,
                capacity: 1000,
                users: 50,
                workers: 12,
                workerReplicas: 5,
                partitions: 32,
                windowMs: 2000,
                rampSeconds: 30,
                windowPhaseMs: 750,
                messagesPerConversation: 3,
                seconds: 60
            }
        ],
        [
            'healthy-jitter',
            {
                kind: 'healthy-jitter',
                adaptive: true,
                replyMs: 500,
                ackMs: 5,
                capacity: 1000,
                users: 50,
                workers: 12,
                windowMs: 2000,
                seconds: 60
            }
        ],
        [
            'error-boundary',
            {
                kind: 'error-boundary',
                adaptive: true,
                replyMs: 500,
                ackMs: 5,
                capacity: 32,
                users: 50,
                workers: 12,
                windowMs: 2000,
                seconds: 90
            }
        ],
        [
            'fast-elastic',
            {
                kind: 'fast',
                adaptive: true,
                replyMs: 40,
                ackMs: 250,
                capacity: 100,
                seconds: Number(process.env.TEST_ADAPTIVE_SECONDS || 45),
                idleSeconds: 40
            }
        ],
        ['gradual-connection', { kind: 'gradual', adaptive: true, replyMs: 160, ackMs: 5, capacity: 12, seconds: 150 }],
        ['slow-connection', { kind: 'slow', adaptive: true, replyMs: 160, ackMs: 5, capacity: 3, seconds: 55 }],
        ['fast-dropped-replies', { kind: 'drop', adaptive: true, replyMs: 30, ackMs: 5, capacity: 9, seconds: 65 }],
        [
            'uncontrolled-dropped-replies',
            { kind: 'drop', adaptive: false, replyMs: 30, ackMs: 5, capacity: 9, seconds: 65 }
        ]
    ];
    const results = [];
    for (const [name, options] of cases) {
        if (process.env.TEST_ADAPTIVE_CASE && process.env.TEST_ADAPTIVE_CASE !== name) continue;
        if (process.env.TEST_ADAPTIVE_SECONDS) options.seconds = Number(process.env.TEST_ADAPTIVE_SECONDS);
        results.push(await scenario(name, options, output));
    }
    assert(results.length);
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(results, null, 2));
}
module.exports = { scenario };
if (require.main === module)
    main().catch(error => {
        console.error(error);
        process.exitCode = 1;
    });
