/* Boots the actual standalone gateway/worker Nest module with test-only environment. */
require('reflect-metadata');
const { connectionMetrics } = require('./connection-metrics.cjs');
const { NestFactory } = require('@nestjs/core');
const { FastifyAdapter } = require('@nestjs/platform-fastify');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const path = require('node:path');
const dist = path.join(process.env.OBF_TEST_DIST || path.resolve(__dirname, '../../dist'), 'src');
const role = process.env.TEST_ROLE;
const Module =
    role === 'gateway'
        ? require(path.join(dist, 'gateway.module')).GatewayModule
        : require(path.join(dist, 'worker.module')).WorkerModule;
async function main() {
    const app = await NestFactory.create(Module, new FastifyAdapter(), { logger: false });
    await app.listen(0, '127.0.0.1');
    const gateway =
        role === 'gateway'
            ? app.get(require(path.join(dist, 'features/directline/directline.gateway')).DirectLineGateway)
            : undefined;
    const loop = monitorEventLoopDelay({ resolution: 20 });
    loop.enable();
    const timer = setInterval(() => {
        if (process.connected)
            process.send({
                type: 'metrics',
                time: Date.now(),
                role,
                pid: process.pid,
                ...process.memoryUsage(),
                ...connectionMetrics(),
                sockets: gateway?.wss.clients.size || 0,
                bufferedBytes: gateway ? [...gateway.wss.clients].reduce((sum, ws) => sum + ws.bufferedAmount, 0) : 0,
                eventLoopP99Ms: loop.percentile(99) / 1e6
            });
        loop.reset();
    }, 1000);
    process.send({
        type: 'ready',
        role,
        url: await app.getUrl(),
        wsUrl: gateway ? `ws://127.0.0.1:${gateway.wss.address().port}` : undefined
    });
    let closing = false;
    const close = async () => {
        if (closing) return;
        closing = true;
        clearInterval(timer);
        loop.disable();
        await app.close();
        process.exit(0);
    };
    process.on('message', message => {
        if (message === 'stop') void close();
    });
    process.on('disconnect', () => void close());
}
main().catch(error => {
    console.error(error);
    process.exit(1);
});
