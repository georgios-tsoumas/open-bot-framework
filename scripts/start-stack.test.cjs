const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const launcher = path.resolve(__dirname, 'start-stack.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
    const deadline = Date.now() + 10000;
    while (!check()) {
        if (Date.now() > deadline) throw new Error('Launcher test timed out');
        await sleep(20);
    }
}
async function fixture(t, overrides = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'obf-launcher-'));
    const servers = await Promise.all(
        Array.from({ length: 4 }, async () => {
            const server = net.createServer();
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            return server;
        })
    );
    const ports = servers.map(server => server.address().port);
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    await fs.mkdir(path.join(root, 'dist', 'src'), { recursive: true });
    const fake = `
const http = require('node:http');
let draining = false;
const server = http.createServer((req, res) => {
    if (req.url === '/health/load') res.end(JSON.stringify({ roles: { api: { waitingSends: 0, process: { requestsInFlight: 0 } } } }));
    else { const down = draining || process.env.TEST_NEVER_READY; res.statusCode = down ? 503 : 200; res.end(JSON.stringify({status: down ? 'draining' : 'ok'})); }
});
server.listen(Number(process.env.PORT), '127.0.0.1');
if (process.env.TEST_PRINT_NODE_NAME) console.log('node=' + process.env.ELASTIC_APM_SERVICE_NODE_NAME);
process.on('message', message => { if (message.type === 'obf:drain') draining = true; });
process.on('SIGTERM', () => { if (!process.env.TEST_IGNORE_TERM) { server.close(); process.disconnect(); } });
`;
    for (const entry of ['main', 'main-gateway', 'main-worker'])
        await fs.writeFile(path.join(root, 'dist', 'src', entry + '.js'), fake);
    const wrapper = path.join(root, 'launch.cjs');
    await fs.writeFile(
        wrapper,
        `try { require(${JSON.stringify(launcher)}).launchStack({root: __dirname}); } catch(e) { console.error(e.message); process.exitCode = 1; }`
    );
    const env = {
        ...process.env,
        LOG_LEVEL: 'info',
        PINO_LOGGER: '',
        KAFKAJS_LOG_LEVEL: '',
        API_PORT: String(ports[0]),
        GATEWAY_HEALTH_PORT: String(ports[1]),
        WORKER_HEALTH_PORT: String(ports[2]),
        SOCKET_PORT: String(ports[3]),
        BIND_HOST: '127.0.0.1',
        DIRECTLINE_HOST: 'https://api.example.test',
        DIRECTLINE_SOCKET_URL: 'wss://socket.example.test',
        STACK_DRAIN_MS: '0',
        STACK_STARTUP_TIMEOUT_MS: '5000',
        STACK_SHUTDOWN_TIMEOUT_MS: '1000',
        ...overrides
    };
    const child = fork(wrapper, [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const events = [];
    let output = '';
    child.on('message', data => events.push(data));
    child.stdout.on('data', data => {
        output += data;
    });
    child.stderr.on('data', data => {
        output += data;
    });
    const ended = once(child, 'exit');
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        await ended;
        for (const event of events.filter(e => e.event === 'child_started')) {
            if (events.some(e => e.event === 'child_exit' && e.role === event.role)) continue;
            try {
                process.kill(event.pid, 'SIGKILL');
            } catch {}
        }
        await fs.rm(root, { recursive: true, force: true });
    });
    return { child, events, ended, output: () => output };
}
test('starts three distinct roles and exits cleanly on SIGTERM', async t => {
    const f = await fixture(t);
    await until(() => f.events.some(e => e.event === 'ready'));
    const children = f.events.filter(e => e.event === 'child_started');
    assert.equal(new Set(children.map(c => c.pid)).size, 3);
    assert.deepEqual(
        children.map(c => c.role),
        ['api', 'gateway', 'worker']
    );
    f.child.kill('SIGTERM');
    assert.equal((await f.ended)[0], 0);
    assert.equal(f.events.filter(e => e.event === 'child_exit').length, 3);
});
test('an unexpected child death stops siblings and exits nonzero', async t => {
    const f = await fixture(t);
    await until(() => f.events.some(e => e.event === 'ready'));
    process.kill(f.events.find(e => e.event === 'child_started' && e.role === 'worker').pid, 'SIGKILL');
    assert.equal((await f.ended)[0], 1);
    assert.equal(f.events.filter(e => e.event === 'child_exit').length, 3);
});
test('shutdown deadline kills children that ignore SIGTERM', async t => {
    const f = await fixture(t, { TEST_IGNORE_TERM: '1', STACK_SHUTDOWN_TIMEOUT_MS: '300' });
    await until(() => f.events.some(e => e.event === 'ready'));
    f.child.kill('SIGTERM');
    assert.equal((await f.ended)[0], 1);
    assert(f.events.some(e => e.event === 'shutdown_deadline'));
});
test('production rejects absent public URLs before starting children', async t => {
    const f = await fixture(t, { DIRECTLINE_HOST: '' });
    assert.equal((await f.ended)[0], 1);
    assert.equal(f.events.filter(e => e.event === 'child_started').length, 0);
    assert.match(f.output(), /DIRECTLINE_HOST/);
});
test('colliding role ports fail before starting children', async t => {
    const f = await fixture(t, { API_PORT: '29999', WORKER_HEALTH_PORT: '29999' });
    assert.equal((await f.ended)[0], 1);
    assert.match(f.output(), /ports must be different/);
});
test('startup deadline shuts down a stack that never becomes ready', async t => {
    const f = await fixture(t, { TEST_NEVER_READY: '1', STACK_STARTUP_TIMEOUT_MS: '300' });
    assert.equal((await f.ended)[0], 1);
    assert(f.events.some(e => e.event === 'startup_deadline'));
    assert.equal(f.events.filter(e => e.event === 'child_exit').length, 3);
});

test('warn suppresses routine supervisor output but preserves child failures and IPC', async t => {
    const f = await fixture(t, { LOG_LEVEL: 'warn' });
    await until(() => f.events.some(e => e.event === 'ready'));
    assert.equal(f.output(), '');
    process.kill(f.events.find(e => e.event === 'child_started' && e.role === 'worker').pid, 'SIGKILL');
    assert.equal((await f.ended)[0], 1);
    assert.match(f.output(), /"log.level":"error"/);
    assert.match(f.output(), /"event.action":"child_exit"/);
    assert.doesNotMatch(f.output(), /"log.level":"info"/);
    assert.equal(f.events.filter(e => e.event === 'child_exit').length, 3);
});
test('silent keeps lifecycle IPC and graceful shutdown without log output', async t => {
    const f = await fixture(t, { LOG_LEVEL: 'silent' });
    await until(() => f.events.some(e => e.event === 'ready'));
    f.child.kill('SIGTERM');
    assert.equal((await f.ended)[0], 0);
    assert.equal(f.output(), '');
    assert.equal(f.events.filter(e => e.event === 'child_exit').length, 3);
});
test('invalid verbosity fails before starting any roles', async t => {
    const f = await fixture(t, { LOG_LEVEL: 'infro' });
    assert.equal((await f.ended)[0], 1);
    assert.equal(f.events.filter(e => e.event === 'child_started').length, 0);
    assert.match(f.output(), /LOG_LEVEL/);
});

test('each role gets its own APM node name and supervisor lines are ECS JSON', async t => {
    const f = await fixture(t, { TEST_PRINT_NODE_NAME: '1', ELASTIC_APM_SERVICE_NODE_NAME: 'pod-1' });
    await until(() => f.events.some(e => e.event === 'ready'));
    await until(() => ['api', 'gateway', 'worker'].every(role => f.output().includes(`node=pod-1-${role}\n`)));
    await until(() => f.output().includes('"event.action":"ready"'));
    const line = f
        .output()
        .split('\n')
        .find(text => text.includes('"event.action":"ready"'));
    const record = JSON.parse(line);
    assert.equal(record['log.level'], 'info');
    assert.equal(record['service.name'], 'open-bot-framework');
    assert.equal(record['service.node.name'], 'pod-1-supervisor');
    assert.ok(record['@timestamp']);
    assert.ok(record['ecs.version']);
});
