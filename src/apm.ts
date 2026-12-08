// Elastic APM agent. Must be the first import of every entrypoint (main.ts, main-gateway.ts,
// main-worker.ts) so it can instrument http, fastify, pg, ioredis, kafkajs and axios before they load.
// Configured through ELASTIC_APM_* env vars; only started when a server URL is set,
// so local dev and tests do not try to reach an APM server on localhost:8200.
// ELASTIC_APM_ACTIVE=false still disables it. Env vars override the defaults passed to start().
// The CommonJS export is an Agent instance with prototype methods. A namespace
// import copies only own properties and loses start()/isStarted().
import apm from 'elastic-apm-node';

if (process.env.ELASTIC_APM_SERVER_URL && !apm.isStarted()) {
    apm.start({
        // One APM service for the three roles; the supervisor tells them apart with
        // ELASTIC_APM_SERVICE_NODE_NAME=<hostname>-<role>.
        serviceName: 'open-bot-framework',
        // Probes would otherwise dominate the transaction list.
        transactionIgnoreUrls: ['/health*']
    });
}

export default apm;
