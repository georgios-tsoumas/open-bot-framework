/* Isolated integration fixture: real OBF HTTP/WS/auth/Redis, fixture bot/credential lookup, no DB/S3. */
require('reflect-metadata');
const { connectionMetrics } = require('./connection-metrics.cjs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const dist = process.env.OBF_TEST_DIST || path.join(root, 'dist');
// Match Nest class identity to the selected build's dependency tree.
const requireBuild = require('node:module').createRequire(path.join(dist, 'package.json'));
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { HttpModule, HttpService } = requireBuild('@nestjs/axios');
const http = require('node:http');
const { ConfigService } = requireBuild('@nestjs/config');
const { JwtService } = requireBuild('@nestjs/jwt');
const { Test } = requireBuild('@nestjs/testing');
const { FastifyAdapter } = requireBuild('@nestjs/platform-fastify');
const Redis = require('ioredis');
const component = (file, name) => require(path.join(dist, 'src/features', file))[name];
const DirectLineGateway = component('directline/directline.gateway', 'DirectLineGateway');
const DirectlineConversationService = component(
    'directline/directline-conversation.service',
    'DirectlineConversationService'
);
const DirectlineTokenService = component('directline/dirtectline-token.service', 'DirectlineTokenService');
const ActivityStoreService = component('directline/activity-store.service', 'ActivityStoreService');
const ConversationPublisher = component('directline/conversation-publisher.service', 'ConversationPublisher');
const AuthorizationService = component('authorization/authorization.service', 'AuthorizationService');
const OpenBotService = component('openbot/openbot.service', 'OpenBotService');
const OpenBotSecretService = component('openbotsecret/openbotsecret.service', 'OpenBotSecretService');
const WebChatService = component('channels/webchat/webchat.service', 'WebChatService');
const StorageService = component('storage/storage.service', 'StorageService');
const AtomicOperationsService = component('atomicity/atomic-operations.service', 'AtomicOperationsService');
const RedisAtomicOperationsManager = component(
    'atomicity/atomic-operations-manager.redis',
    'RedisAtomicOperationsManager'
);
const DrainStateService = component('health/drain-state.service', 'DrainStateService');
const SocketLoadService = component('health/socket-load.service', 'SocketLoadService');
const DummyResponseService = component('dummy-response/dummy-response.service', 'DummyResponseService');
const { REDIS_CLIENT, REDIS_SUBSCRIBER } = require(path.join(dist, 'src/features/redis/redis.constants'));

async function main() {
    const redis = new Redis(process.env.OBF_TEST_REDIS_URI);
    const subscriber = new Redis(process.env.OBF_TEST_REDIS_URI);
    await Promise.all([redis.ping(), subscriber.ping()]);
    const jwt = new JwtService({ secret: process.env.TEST_JWT_SECRET });
    const config = new ConfigService({
        ...process.env,
        BOT_DISPATCH_MODE: process.env.TEST_ROLE === 'api' ? 'queued' : 'inline',
        SOCKET_PORT: '0',
        SHUTDOWN_DRAIN_MS: '0',
        DIRECTLINE_HOST: 'http://127.0.0.1',
        DIRECTLINE_SOCKET_URL: 'ws://127.0.0.1'
    });
    const module = await Test.createTestingModule({
        imports: [HttpModule],
        controllers: [
            component('directline/directline.controller', 'DirectlineController'),
            component('directline/directline-alt.controller', 'DirectlineAltController')
        ],
        providers: [
            DirectlineConversationService,
            DirectlineTokenService,
            ...(process.env.TEST_ROLE === 'api'
                ? [component('dispatch/dispatch.service', 'DispatchService')]
                : [DirectLineGateway]),
            ActivityStoreService,
            ConversationPublisher,
            AtomicOperationsService,
            AuthorizationService,
            DrainStateService,
            SocketLoadService,
            DummyResponseService,
            { provide: ConfigService, useValue: config },
            { provide: JwtService, useValue: jwt },
            { provide: REDIS_CLIENT, useValue: redis },
            { provide: REDIS_SUBSCRIBER, useValue: subscriber },
            { provide: 'ATOMIC_OPERATIONS_PROVIDER', useValue: new RedisAtomicOperationsManager(redis) },
            {
                provide: OpenBotService,
                useValue: {
                    findByHandleCached: () => ({
                        id: process.env.TEST_BOT_CONNECTION_ID || 'fixture-bot-connection',
                        endpoint: process.env.TEST_BOT_URL
                    })
                }
            },
            { provide: OpenBotSecretService, useValue: { findValidByIdCached: () => ({ id: 'emulated-bot' }) } },
            { provide: WebChatService, useValue: {} },
            { provide: StorageService, useValue: {} }
        ]
    }).compile();
    const app = module.createNestApplication(new FastifyAdapter(), { logger: false });
    await app.listen(Number(process.env.TEST_API_PORT || 0), '127.0.0.1');
    // Controlled polling baseline for the completion-notification benchmark only.
    if (process.env.TEST_ROLE === 'api' && process.env.TEST_DISABLE_ACK_NOTIFICATIONS === '1') {
        const dispatch = app.get(component('dispatch/dispatch.service', 'DispatchService'));
        await subscriber.unsubscribe(dispatch.completionChannel());
    }
    const url = await app.getUrl();
    const gateway = process.env.TEST_ROLE === 'api' ? undefined : app.get(DirectLineGateway);
    const wsUrl = gateway ? `ws://127.0.0.1:${gateway.wss.address().port}` : process.env.TEST_GATEWAY_URL;
    Object.defineProperty(app.get(DirectlineConversationService), 'host', { value: url });
    Object.defineProperty(app.get(DirectlineConversationService), 'socketUrl', { value: wsUrl });
    let botInflight = 0;
    const axios = app.get(HttpService).axiosRef;
    const trace = (event, config, extra = {}) => {
        const activity = typeof config?.data === 'string' ? JSON.parse(config.data) : config?.data;
        process.send?.({
            type: 'trace',
            event,
            trace: activity?.channelData?.emulation?.trace,
            time: Date.now(),
            ...extra
        });
    };
    axios.interceptors.request.use(config => {
        botInflight++;
        trace('obf_dispatch_start', config);
        return config;
    });
    axios.interceptors.response.use(
        response => {
            botInflight--;
            trace('obf_dispatch_end', response.config, { status: response.status });
            return response;
        },
        error => {
            botInflight--;
            trace('obf_dispatch_error', error.config, { code: error.code, status: error.response?.status });
            return Promise.reject(error);
        }
    );
    let lastCpu = process.cpuUsage();
    const loop = monitorEventLoopDelay({ resolution: 20 });
    loop.enable();
    const timer = setInterval(() => {
        const load = app.get(SocketLoadService);
        process.send?.({
            type: 'metrics',
            time: Date.now(),
            pid: process.pid,
            botInflight,
            outboundHttpSockets: Object.values(http.globalAgent.sockets).reduce((sum, list) => sum + list.length, 0),
            queuedHttpRequests: Object.values(http.globalAgent.requests).reduce((sum, list) => sum + list.length, 0),
            cpuMicros: process.cpuUsage(lastCpu),
            ...process.memoryUsage(),
            ...connectionMetrics(),
            mappedConversations: gateway?.sockets.size || 0,
            actualSockets: gateway?.wss.clients.size || 0,
            reportedSockets: load.count(),
            bufferedBytes: gateway ? [...gateway.wss.clients].reduce((n, ws) => n + ws.bufferedAmount, 0) : 0,
            eventLoopP99Ms: loop.percentile(99) / 1e6,
            ...(load.metrics ? { gateway: load.metrics() } : {})
        });
        loop.reset();
        lastCpu = process.cpuUsage();
    }, 1000);
    process.send?.({ type: 'ready', url, wsUrl, pid: process.pid });
    process.on('message', async message => {
        if (message === 'stop') {
            clearInterval(timer);
            loop.disable();
            await app.close();
            await Promise.all([redis.quit(), subscriber.quit()]);
            process.exit(0);
        }
    });
}
main().catch(error => {
    console.error(error);
    process.exit(1);
});
