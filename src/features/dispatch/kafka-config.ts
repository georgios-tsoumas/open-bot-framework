import { loggingConfiguration } from '../../logging';
import { ConfigService } from '@nestjs/config';
import { Kafka, KafkaConfig, logLevel } from 'kafkajs';

export function dispatchKafka(config: ConfigService): Kafka {
    const brokers = config
        .getOrThrow<string>('KAFKA_BROKERS')
        .split(',')
        .map(value => value.trim())
        .filter(Boolean);
    if (!brokers.length) throw new Error('KAFKA_BROKERS must contain at least one broker');
    const protocol = (config.get<string>('KAFKA_SECURITY_PROTOCOL') || 'PLAINTEXT').toUpperCase();
    if (!['PLAINTEXT', 'SSL', 'SASL_SSL', 'SASL_PLAINTEXT'].includes(protocol))
        throw new Error('Unsupported KAFKA_SECURITY_PROTOCOL');
    const options: KafkaConfig = {
        brokers,
        clientId: config.get<string>('KAFKA_CLIENT_ID') || 'obf-dispatch',
        ssl: protocol === 'SSL' || protocol === 'SASL_SSL',
        connectionTimeout: 3000,
        requestTimeout: 5000,
        retry: { retries: 2, initialRetryTime: 100, maxRetryTime: 1000 },
        logLevel:
            logLevel[
                loggingConfiguration({
                    LOG_LEVEL: config.get<string>('LOG_LEVEL'),
                    PINO_LOGGER: config.get<string>('PINO_LOGGER'),
                    KAFKAJS_LOG_LEVEL: config.get<string>('KAFKAJS_LOG_LEVEL')
                }).kafkaLevel
            ]
    };
    if (protocol.startsWith('SASL_')) {
        const mechanism = config.get<string>('KAFKA_SASL_MECHANISM') || 'plain';
        if (mechanism !== 'plain' && mechanism !== 'scram-sha-256' && mechanism !== 'scram-sha-512')
            throw new Error('Unsupported KAFKA_SASL_MECHANISM');
        const credentials = {
            username: config.getOrThrow<string>('KAFKA_SASL_USERNAME'),
            password: config.getOrThrow<string>('KAFKA_SASL_PASSWORD')
        };
        if (mechanism === 'plain') options.sasl = { mechanism, ...credentials };
        else if (mechanism === 'scram-sha-256') options.sasl = { mechanism, ...credentials };
        else options.sasl = { mechanism, ...credentials };
    }
    return new Kafka(options);
}
