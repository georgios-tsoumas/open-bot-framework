/* Local development provisioning only. Never creates or alters a production topic. */
const { Kafka, logLevel } = require('kafkajs');
async function main() {
    const brokers = (process.env.KAFKA_BROKERS || 'localhost:19092').split(',').map(value => value.trim());
    const topic = process.env.KAFKA_DISPATCH_TOPIC || 'obf-local-v2-dispatch';
    const partitions = Number(process.env.KAFKA_DISPATCH_PARTITIONS || 32);
    if (!brokers.every(broker => /^(localhost|127\.0\.0\.1):\d+$/.test(broker)) || !topic.startsWith('obf-local-'))
        throw new Error('Local provisioning requires loopback brokers and an obf-local- topic name');
    if (!Number.isInteger(partitions) || partitions < 1 || partitions > 128)
        throw new Error('Local provisioning accepts 1–128 partitions');
    const admin = new Kafka({ brokers, clientId: 'obf-local-provision', logLevel: logLevel.ERROR }).admin();
    try {
        await admin.connect();
        await admin.createTopics({
            waitForLeaders: true,
            topics: [
                {
                    topic,
                    numPartitions: partitions,
                    replicationFactor: 1,
                    configEntries: [
                        { name: 'retention.ms', value: '86400000' },
                        { name: 'min.insync.replicas', value: '1' }
                    ]
                }
            ]
        });
        const metadata = await admin.fetchTopicMetadata({ topics: [topic] });
        if (metadata.topics[0].partitions.length !== partitions)
            throw new Error('Existing topic has a different partition count; it was not changed');
        console.log(JSON.stringify({ topic, partitions, local: true }));
    } finally {
        await admin.disconnect();
    }
}
main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
