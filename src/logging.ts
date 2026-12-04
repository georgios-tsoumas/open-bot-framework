import type { LogLevel } from '@nestjs/common';

const levels = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] as const;
export type AppLogLevel = (typeof levels)[number];
type KafkaLogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'NOTHING';

// Pure configuration shared by the compiled roles and the Node supervisor.
export function loggingConfiguration(env: Record<string, string | undefined> = process.env) {
    const raw = env.LOG_LEVEL?.trim() || env.PINO_LOGGER?.trim() || 'info';
    const level = raw.toLowerCase() as AppLogLevel;
    if (!levels.includes(level))
        throw new Error('LOG_LEVEL (or PINO_LOGGER) must be trace, debug, info, warn, error, fatal or silent');
    const nestLevel: Record<Exclude<AppLogLevel, 'silent'>, LogLevel> = {
        trace: 'verbose',
        debug: 'debug',
        info: 'log',
        warn: 'warn',
        error: 'error',
        fatal: 'fatal'
    };
    const nestLevels = levels
        .slice(levels.indexOf(level))
        .filter(value => value !== 'silent')
        .map(value => nestLevel[value]);
    const kafkaLevels: Record<AppLogLevel, KafkaLogLevel> = {
        trace: 'DEBUG',
        debug: 'DEBUG',
        info: 'INFO',
        warn: 'WARN',
        error: 'ERROR',
        fatal: 'NOTHING',
        silent: 'NOTHING'
    };
    const kafkaLevel = (env.KAFKAJS_LOG_LEVEL?.trim().toUpperCase() || kafkaLevels[level]) as KafkaLogLevel;
    if (!['DEBUG', 'INFO', 'WARN', 'ERROR', 'NOTHING'].includes(kafkaLevel))
        throw new Error('KAFKAJS_LOG_LEVEL must be DEBUG, INFO, WARN, ERROR or NOTHING');
    return { level, nestLevels, kafkaLevel };
}

export function shouldLog(threshold: AppLogLevel, severity: Exclude<AppLogLevel, 'silent'>): boolean {
    return levels.indexOf(severity) >= levels.indexOf(threshold);
}
