import { ConsoleLogger, Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { dispatchKafka } from './features/dispatch/kafka-config';
import { loggerOptions, loggerParams, loggingConfiguration, redactUrl, shouldLog } from './logging';
import pino from 'pino';

@Module({})
class LoggingTestModule {}

describe('shared logging configuration', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        Logger.overrideLogger(['verbose', 'debug', 'log', 'warn', 'error', 'fatal']);
    });

    it('defaults to info, accepts the PINO alias and gives LOG_LEVEL precedence', () => {
        expect(loggingConfiguration({}).level).toBe('info');
        expect(loggingConfiguration({ PINO_LOGGER: ' WARN ' }).level).toBe('warn');
        expect(loggingConfiguration({ LOG_LEVEL: ' DEBUG ', PINO_LOGGER: 'invalid' }).level).toBe('debug');
    });

    it.each(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'])(
        'filters actual Nest output at %s',
        level => {
            const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
            const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
            const config = loggingConfiguration({ LOG_LEVEL: level });
            const logger = new ConsoleLogger('LoggingProbe', { logLevels: config.nestLevels, colors: false });
            logger.verbose('probe-trace');
            logger.debug('probe-debug');
            logger.log('probe-info');
            logger.warn('probe-warn');
            logger.error('probe-error');
            logger.fatal('probe-fatal');
            const output = [...stdout.mock.calls, ...stderr.mock.calls].map(call => String(call[0])).join('');
            const severities = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
            const expected =
                level === 'silent'
                    ? []
                    : severities.slice(severities.indexOf(config.level as (typeof severities)[number]));
            for (const severity of severities) {
                expect(output.includes('probe-' + severity)).toBe(expected.includes(severity));
                expect(shouldLog(config.level, severity)).toBe(expected.includes(severity));
            }
        }
    );

    it('filters bootstrap and injected Nest Logger instances before startup output', async () => {
        const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
        const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const app = await NestFactory.createApplicationContext(LoggingTestModule, {
            logger: loggingConfiguration({ LOG_LEVEL: 'warn' }).nestLevels
        });
        try {
            const logger = new Logger('ServiceProbe');
            logger.log('hidden-info');
            logger.debug('hidden-debug');
            logger.warn('visible-warning');
            logger.error('visible-error');
            const output = [...stdout.mock.calls, ...stderr.mock.calls].map(call => String(call[0])).join('');
            expect(output).not.toContain('Starting Nest application');
            expect(output).not.toContain('dependencies initialized');
            expect(output).not.toContain('hidden-');
            expect(output).toContain('visible-warning');
            expect(output).toContain('visible-error');
        } finally {
            await app.close();
        }
    });

    it('fails invalid configuration and allows an independent Kafka threshold', () => {
        expect(() => loggingConfiguration({ LOG_LEVEL: 'infro' })).toThrow(/LOG_LEVEL/);
        expect(() => loggingConfiguration({ KAFKAJS_LOG_LEVEL: 'verbose' })).toThrow(/KAFKAJS_LOG_LEVEL/);
        expect(loggingConfiguration({ LOG_LEVEL: 'warn' }).kafkaLevel).toBe('WARN');
        expect(loggingConfiguration({ LOG_LEVEL: 'silent' }).kafkaLevel).toBe('NOTHING');
        expect(loggingConfiguration({ LOG_LEVEL: 'warn', KAFKAJS_LOG_LEVEL: 'DEBUG' }).kafkaLevel).toBe('DEBUG');
    });

    it('filters Kafka output without hiding the broker rebalance error', () => {
        // KafkaJS also reads its native override directly from the process environment.
        const original = process.env.KAFKAJS_LOG_LEVEL;
        delete process.env.KAFKAJS_LOG_LEVEL;
        try {
            const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
            const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
            const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
            const kafka = dispatchKafka(new ConfigService({ KAFKA_BROKERS: '127.0.0.1:1', LOG_LEVEL: 'warn' }));
            kafka.logger().info('hidden-info');
            kafka.logger().warn('visible-warning');
            kafka.logger().error('The group is rebalancing, so a rejoin is needed');
            expect(info).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledTimes(1);
            expect(error).toHaveBeenCalledTimes(1);
            const quiet = dispatchKafka(new ConfigService({ KAFKA_BROKERS: '127.0.0.1:1', LOG_LEVEL: 'silent' }));
            quiet.logger().error('hidden-error');
            expect(error).toHaveBeenCalledTimes(1);
        } finally {
            if (original === undefined) delete process.env.KAFKAJS_LOG_LEVEL;
            else process.env.KAFKAJS_LOG_LEVEL = original;
        }
    });
});

describe('ECS logger', () => {
    type Line = Record<string, unknown> & {
        message: string;
        error: { stack_trace: string };
        req: { url: string; headers: Record<string, string> };
    };
    function capture(env: Record<string, string | undefined>) {
        const lines: Line[] = [];
        const logger = pino(loggerOptions(env), {
            write: (text: string) => void lines.push(JSON.parse(text) as Line)
        });
        return { logger, lines };
    }

    it('writes ECS JSON with the service identity shared with APM', () => {
        const { logger, lines } = capture({ ELASTIC_APM_SERVICE_NODE_NAME: 'pod-1-worker' });
        logger.error({ err: new Error('boom'), obf: { conversation_id: 'c1' } }, 'Bot delivery failed');
        expect(lines[0]).toMatchObject({
            'log.level': 'error',
            message: 'Bot delivery failed',
            'service.name': 'open-bot-framework',
            'service.node.name': 'pod-1-worker',
            error: { type: 'Error', message: 'boom' },
            obf: { conversation_id: 'c1' }
        });
        expect(lines[0]['@timestamp']).toBeDefined();
        expect(lines[0]['ecs.version']).toBeDefined();
        expect(lines[0].error.stack_trace).toContain('boom');
    });

    it('keeps the LOG_LEVEL / PINO_LOGGER threshold', () => {
        const { logger, lines } = capture({ PINO_LOGGER: 'warn' });
        logger.info('hidden');
        logger.warn('visible');
        expect(lines.map(line => line.message)).toEqual(['visible']);
        expect(capture({ LOG_LEVEL: 'silent' }).logger.level).toBe('silent');
        expect(() => loggerOptions({ LOG_LEVEL: 'infro' })).toThrow(/LOG_LEVEL/);
    });

    it('redacts DirectLine credentials from logged requests', () => {
        const { logger, lines } = capture({});
        logger.info(
            {
                req: {
                    url: '/v3/directline/conversations/c1/stream?watermark=3&t=SECRET',
                    query: { t: 'SECRET', watermark: '3' },
                    headers: { authorization: 'Bearer SECRET', cookie: 'sid=SECRET', host: 'obf' }
                },
                res: { headers: { 'set-cookie': ['sid=SECRET'] } }
            },
            'request'
        );
        expect(JSON.stringify(lines[0])).not.toContain('SECRET');
        expect(lines[0].req.url).toBe('/v3/directline/conversations/c1/stream?watermark=3&t=[REDACTED]');
        expect(lines[0].req.headers.host).toBe('obf');
        expect(redactUrl('/a?x=1&t=abc#frag')).toBe('/a?x=1&t=[REDACTED]#frag');
        expect(redactUrl('/a?tt=1')).toBe('/a?tt=1');
    });

    it('turns request auto-logging off for nestjs-pino', () => {
        expect(loggerParams({})).toMatchObject({
            pinoHttp: { autoLogging: false, quietReqLogger: true, level: 'info' }
        });
    });
});
