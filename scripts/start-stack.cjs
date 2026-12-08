/* One container, three isolated Node processes. Docker invokes this directly so signals reach the supervisor. */
const { fork } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Roles share one APM service; this name tells api, gateway, worker and the supervisor apart.
const nodeName = role => `${process.env.ELASTIC_APM_SERVICE_NODE_NAME || os.hostname()}-${role}`;

function configuration({ local = false, root = path.resolve(__dirname, '..') } = {}) {
    // Keep injected values; .env.local takes precedence over .env.
    for (const name of ['.env.local', '.env']) {
        const file = path.join(root, name);
        if (fs.existsSync(file)) process.loadEnvFile(file);
    }
    const { loggingConfiguration } = require('../dist/src/logging.js');
    const logging = loggingConfiguration();
    const integer = (name, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) => {
        const n = Number(process.env[name] || fallback);
        if (!Number.isSafeInteger(n) || n < min || n > max)
            throw new Error(`${name} must be an integer between ${min} and ${max}`);
        return n;
    };
    const ports = {
        api: integer('API_PORT', process.env.PORT || 1986, 1, 65535),
        gateway: integer('GATEWAY_HEALTH_PORT', 1987, 1, 65535),
        worker: integer('WORKER_HEALTH_PORT', 1988, 1, 65535),
        socket: integer('SOCKET_PORT', 1992, 1, 65535)
    };
    if (new Set(Object.values(ports)).size !== 4)
        throw new Error('API, worker, gateway health and socket ports must be different');
    const env = {
        ...process.env,
        LOG_LEVEL: logging.level,
        KAFKAJS_LOG_LEVEL: logging.kafkaLevel,
        ...(local ? {} : { NODE_ENV: process.env.NODE_ENV || 'production' }),
        DIRECTLINE_HOST: process.env.DIRECTLINE_HOST || (local ? `http://127.0.0.1:${ports.api}` : ''),
        DIRECTLINE_SOCKET_URL: process.env.DIRECTLINE_SOCKET_URL || (local ? `ws://127.0.0.1:${ports.socket}` : ''),
        API_PORT: String(ports.api),
        GATEWAY_HEALTH_PORT: String(ports.gateway),
        WORKER_HEALTH_PORT: String(ports.worker),
        SOCKET_PORT: String(ports.socket),
        OBF_SUPERVISED: '1'
    };
    for (const [name, protocols] of [
        ['DIRECTLINE_HOST', ['http:', 'https:']],
        ['DIRECTLINE_SOCKET_URL', ['ws:', 'wss:']]
    ]) {
        let url;
        try {
            url = new URL(env[name]);
        } catch {
            throw new Error(`${name} must be explicitly configured as a public URL for production`);
        }
        if (!protocols.includes(url.protocol)) throw new Error(`Invalid protocol for ${name}`);
    }
    const roles = [
        ['api', 'main'],
        ['gateway', 'main-gateway'],
        ['worker', 'main-worker']
    ].map(([role, entry]) => {
        const file = path.join(root, 'dist', 'src', entry + '.js');
        if (!fs.existsSync(file)) throw new Error(`Missing compiled entry point ${entry}; run npm run build first`);
        return { role, file, port: ports[role] };
    });
    return {
        env,
        logging,
        ports,
        roles,
        startupMs: integer('STACK_STARTUP_TIMEOUT_MS', 60000),
        shutdownMs: integer('STACK_SHUTDOWN_TIMEOUT_MS', 45000),
        drainMs: integer('STACK_DRAIN_MS', 5000, 0)
    };
}

function launchStack(options) {
    const config = configuration(options);
    const { createLogger } = require('../dist/src/logging.js');
    // Same ECS JSON as the roles, so Kibana parses supervisor and application lines alike.
    const logger = createLogger({ ...config.env, ELASTIC_APM_SERVICE_NODE_NAME: nodeName('supervisor') }, false);
    const children = [];
    let stopping = false;
    let ready = false;
    let startupTimer;
    const apiHost =
        config.env.BIND_HOST && !['0.0.0.0', '::'].includes(config.env.BIND_HOST) ? config.env.BIND_HOST : '127.0.0.1';
    const apiBase = `http://${apiHost.includes(':') ? '[' + apiHost + ']' : apiHost}:${config.ports.api}`;
    const running = child => child.exitCode === null && child.signalCode === null;
    const notify = (event, level = 'info', err) => {
        const { event: action, ...detail } = event;
        logger[level]({ ...(err ? { err } : {}), 'event.action': action, obf: detail }, `Supervisor: ${action}`);
        if (process.send && process.connected) process.send(event);
    };
    const signal = (child, value) => {
        if (running(child)) child.kill(value);
    };
    const drain = child => {
        if (child.connected) child.send({ type: 'obf:drain' }, () => undefined);
    };
    const exited = child => (running(child) ? new Promise(resolve => child.once('exit', resolve)) : Promise.resolve());
    const read = async url => {
        const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
        if (!response.ok) throw new Error('Health request failed');
        return response.json();
    };
    async function stop(code, graceful) {
        if (stopping) return;
        stopping = true;
        process.exitCode = code;
        clearTimeout(startupTimer);
        notify({ event: 'stopping', graceful, code }, code ? 'error' : 'info');
        const force = setTimeout(() => {
            process.exitCode = 1;
            notify({ event: 'shutdown_deadline' }, 'error');
            children.forEach(({ child }) => signal(child, 'SIGKILL'));
        }, config.shutdownMs);
        try {
            if (graceful && ready) {
                children.forEach(({ child }) => drain(child));
                const deadline =
                    Date.now() +
                    Math.min(
                        config.shutdownMs / 2,
                        Number(config.env.DISPATCH_SEND_TIMEOUT_MS || 15000) + config.drainMs
                    );
                const minimum = Date.now() + config.drainMs;
                while (Date.now() < deadline) {
                    try {
                        const sample = await read(apiBase + '/health/load');
                        if (
                            Date.now() >= minimum &&
                            sample.roles?.api?.waitingSends === 0 &&
                            sample.roles?.api?.process?.requestsInFlight === 0
                        )
                            break;
                    } catch {
                        break;
                    }
                    await sleep(100);
                }
                // Keep callback API and sockets alive until this worker's active HTTP calls finish.
                const worker = children.find(entry => entry.role === 'worker')?.child;
                if (worker) {
                    signal(worker, 'SIGTERM');
                    await exited(worker);
                }
            }
            children.forEach(({ child }) => signal(child, 'SIGTERM'));
            await Promise.all(children.map(({ child }) => exited(child)));
        } finally {
            clearTimeout(force);
        }
    }
    for (const { role, file, port } of config.roles) {
        const child = fork(file, [], {
            env: {
                ...config.env,
                PORT: String(port),
                ELASTIC_APM_SERVICE_NODE_NAME: nodeName(role),
                OBF_STACK_MODE: role === 'api' ? '1' : '0',
                BIND_HOST: role === 'api' ? config.env.BIND_HOST || '0.0.0.0' : '127.0.0.1'
            },
            stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
            windowsHide: true
        });
        children.push({ role, child });
        notify({ event: 'child_started', role, pid: child.pid, port });
        child.once('error', err => {
            notify({ event: 'child_error', role }, 'error', err);
            void stop(1, false);
        });
        child.once('exit', (code, signal) => {
            notify({ event: 'child_exit', role, code, signal }, stopping ? 'info' : 'error');
            if (!stopping) void stop(1, false);
        });
    }
    startupTimer = setTimeout(() => {
        notify({ event: 'startup_deadline' }, 'error');
        void stop(1, false);
    }, config.startupMs);
    void (async () => {
        while (!stopping && !ready) {
            try {
                const sample = await read(apiBase + '/health/ready');
                if (sample.status === 'ok') {
                    ready = true;
                    clearTimeout(startupTimer);
                    notify({ event: 'ready' });
                    break;
                }
            } catch {}
            await sleep(250);
        }
    })();
    process.once('SIGINT', () => {
        void stop(0, true);
    });
    process.once('SIGTERM', () => {
        void stop(0, true);
    });
    return { children, stop };
}

/**
 * A stack that cannot start is one ECS `fatal` line, written even with LOG_LEVEL=silent or an
 * invalid LOG_LEVEL. Plain stderr is the fallback when the application is not built.
 */
function reportStartupFailure(error) {
    try {
        const { createLogger } = require('../dist/src/logging.js');
        const env = { ...process.env, LOG_LEVEL: 'fatal', ELASTIC_APM_SERVICE_NODE_NAME: nodeName('supervisor') };
        createLogger(env, false).fatal({ err: error, 'event.action': 'startup_failed' }, error.message);
    } catch {
        console.error(error.message);
    }
    process.exitCode = 1;
}

module.exports = { configuration, launchStack, reportStartupFailure };
if (require.main === module) {
    try {
        launchStack({ local: process.argv.includes('--local') });
    } catch (error) {
        reportStartupFailure(error);
    }
}
