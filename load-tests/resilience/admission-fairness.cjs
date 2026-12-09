const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const Redis = require('ioredis');
const { ConfigService } = require('@nestjs/config');
const modulePath = process.env.TEST_ADMISSION_MODULE || '../../dist/src/features/dispatch/adaptive-delivery.js';
const { AdaptiveDelivery } = require(path.resolve(__dirname, modulePath));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
    const uri = process.env.OBF_TEST_REDIS_URI;
    assert(uri && ['127.0.0.1', 'localhost'].includes(new URL(uri).hostname), 'Explicit loopback Redis required');
    const redis = new Redis(uri),
        peer = redis.duplicate();
    const prefix = `obf-admission-repro-${randomUUID()}`;
    const config = new ConfigService({
        BOT_ADAPTIVE_ENABLED: 'true',
        BOT_ADAPTIVE_INITIAL_RATE: '8',
        BOT_ADAPTIVE_REPLY_TIMEOUT_MS: '60000'
    });
    const first = new AdaptiveDelivery(redis, config, prefix),
        other = new AdaptiveDelivery(peer, config, prefix);
    const item = () => ({
        botConnectionId: 'fixture',
        endpoint: 'http://isolated.invalid/bot',
        conversationId: randomUUID(),
        activity: { id: randomUUID(), type: 'message' }
    });
    try {
        const initial = item(),
            older = item();
        await first.acquire(initial);
        await first.fail(initial, true);
        assert((await first.acquire(older)) > 0);
        const start = Date.now();
        let admitted = false,
            newerAdmitted = 0;
        // Reproduce a live older poller whose new competitors reach each available
        // permit slightly earlier. Old code can keep overtaking it indefinitely.
        for (let iteration = 0; iteration < 80; iteration++) {
            await sleep(126);
            const newer = item();
            if ((await other.acquire(newer)) === 0) {
                newerAdmitted++;
                await other.fail(newer, true);
            }
            if ((await first.acquire(older)) === 0) {
                admitted = true;
                await first.fail(older, true);
                await other.fail(newer, true);
                break;
            }
        }
        const result = { admitted, waitedMs: Date.now() - start, newerAdmitted, rate: 8 };
        console.log(JSON.stringify(result));
        if (process.env.TEST_EXPECT_FAIR === 'true') {
            assert(admitted, 'An active older waiter was starved');
            assert.equal(newerAdmitted, 0, 'New arrivals overtook the older waiter');
        }
    } finally {
        const keys = await redis.keys(`${prefix}:*`);
        if (keys.length) await redis.del(...keys);
        await Promise.all([redis.quit(), peer.quit()]);
    }
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
