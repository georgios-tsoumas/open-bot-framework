import type { LogLevel } from '@nestjs/common';
import { ecsFormat } from '@elastic/ecs-pino-format';
import type { Params } from 'nestjs-pino';
import pino, { Logger, LoggerOptions } from 'pino';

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

/** Hide the DirectLine stream token (`t` query parameter) wherever a URL is logged. */
export function redactUrl(url: string): string {
    return url.replace(/([?&]t=)[^&#]*/g, '$1[REDACTED]');
}

/**
 * Pino options shared by the three roles and the supervisor: ECS JSON at the LOG_LEVEL threshold.
 * When the APM agent runs, the ECS formatter adds trace.id / transaction.id / span.id to every
 * line, so apm.ts must be imported before this is called.
 */
export function loggerOptions(
    env: Record<string, string | undefined> = process.env,
    apmIntegration = true
): LoggerOptions {
    return {
        ...ecsFormat({
            convertErr: true,
            apmIntegration,
            // Same identity as the APM agent, so logs and traces meet in Kibana even with APM off.
            serviceName: env.ELASTIC_APM_SERVICE_NAME || 'open-bot-framework',
            serviceNodeName: env.ELASTIC_APM_SERVICE_NODE_NAME
        }),
        level: loggingConfiguration(env).level,
        // DirectLine credentials must never reach the log pipeline.
        redact: {
            paths: ['req.headers.authorization', 'req.headers.cookie', 'req.query.t', 'res.headers["set-cookie"]'],
            censor: '[REDACTED]'
        },
        serializers: {
            req: (req: { url?: unknown }) => (typeof req.url === 'string' ? { ...req, url: redactUrl(req.url) } : req)
        }
    };
}

/** nestjs-pino module parameters. Request auto-logging stays off; errors are logged by the filter. */
export function loggerParams(env: Record<string, string | undefined> = process.env): Params {
    return { pinoHttp: { ...loggerOptions(env), autoLogging: false, quietReqLogger: true } };
}

/**
 * Standalone ECS logger for code that runs outside Nest: the supervisor and a failed bootstrap.
 * The supervisor has no traces, so it passes apmIntegration=false and never loads the agent.
 */
export function createLogger(env: Record<string, string | undefined> = process.env, apmIntegration = true): Logger {
    return pino(loggerOptions(env, apmIntegration));
}
