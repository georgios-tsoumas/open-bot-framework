/* Test-only socket accounting; never emits addresses or credentials. */
const { Socket } = require('node:net');
function connectionMetrics() {
    const redisPort = Number(new URL(process.env.REDIS_URI || process.env.OBF_TEST_REDIS_URI).port || 6379);
    const kafkaPorts = new Set(
        (process.env.KAFKA_BROKERS || '').split(',').map(broker => Number(broker.split(':').at(-1)))
    );
    const sockets = process._getActiveHandles().filter(handle => handle instanceof Socket && !handle.destroyed);
    return {
        redisTcpConnections: sockets.filter(socket => socket.remotePort === redisPort).length,
        kafkaTcpConnections: sockets.filter(socket => kafkaPorts.has(socket.remotePort)).length
    };
}
module.exports = { connectionMetrics };
