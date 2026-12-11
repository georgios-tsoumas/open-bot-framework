/* Dedicated topics on the local development broker; never use shared application topics/groups. */
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Kafka, logLevel } = require('kafkajs');

async function createTestKafka(partitions = 32) {
    const brokers = (process.env.OBF_TEST_KAFKA_BROKERS || '127.0.0.1:19092').split(',');
    assert(
        brokers.every(broker => /^(127\.0\.0\.1|localhost):\d+$/.test(broker)),
        'Test Kafka brokers must be loopback addresses'
    );
    const topic = `obf-local-dispatch-${randomUUID()}`;
    const admin = new Kafka({ brokers, clientId: 'obf-local-test-admin', logLevel: logLevel.ERROR }).admin();
    try {
        await admin.connect();
        await admin.createTopics({
            waitForLeaders: false,
            topics: [
                {
                    topic,
                    numPartitions: partitions,
                    replicationFactor: 1,
                    configEntries: [
                        { name: 'retention.ms', value: '3600000' },
                        { name: 'min.insync.replicas', value: '1' }
                    ]
                }
            ]
        });
        let ready = false;
        for (let attempt = 0; attempt < 300; attempt++) {
            try {
                const metadata = await admin.fetchTopicMetadata({ topics: [topic] });
                if (
                    metadata.topics[0]?.partitions.length === partitions &&
                    metadata.topics[0].partitions.every(p => p.leader >= 0)
                ) {
                    ready = true;
                    break;
                }
            } catch (error) {
                if (![3, 5, 6].includes(error.code) && !error.retriable) throw error;
            }
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        if (!ready) throw Error('Isolated Kafka topic did not become ready');
    } catch (error) {
        // Only this fixture's UUID topic is eligible for cleanup.
        await admin.deleteTopics({ topics: [topic] }).catch(() => undefined);
        await admin.disconnect();
        throw error;
    }
    return {
        env: {
            KAFKA_BROKERS: brokers.join(','),
            KAFKA_DISPATCH_TOPIC: topic,
            KAFKA_DISPATCH_GROUP: `${topic}-workers`,
            KAFKA_DISPATCH_PARTITIONS: String(partitions),
            KAFKA_SECURITY_PROTOCOL: 'PLAINTEXT',
            DISPATCH_CONCURRENCY: '256'
        },
        async close() {
            try {
                await admin.deleteTopics({ topics: [topic] });
            } finally {
                await admin.disconnect();
            }
        }
    };
}
module.exports = { createTestKafka };
