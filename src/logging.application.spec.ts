import { Controller, Get, Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger as PinoLogger, LoggerModule } from 'nestjs-pino';
import { Options } from 'pino-http';
import { BotDeliveryException } from './features/dispatch/bot-delivery.exception';
import { ReadinessLog } from './features/health/readiness-log';
import { AllExceptionsFilter } from './filters/exception.filter';
import { loggerParams, loggingConfiguration } from './logging';

type Line = Record<string, unknown> & { message?: string };
const lines: Line[] = [];
const stream = { write: (text: string) => void lines.push(JSON.parse(text) as Line) };

@Controller()
class ProbeController {
    private readonly logger = new Logger('Probe');

    @Get('ok')
    ok() {
        this.logger.log({ obf: { conversation_id: 'c1' } }, 'handled');
        return { ok: true };
    }

    @Get('fail')
    fail() {
        throw new BotDeliveryException('ack_timeout');
    }
}

@Module({
    imports: [LoggerModule.forRoot({ pinoHttp: [loggerParams({ LOG_LEVEL: 'info' }).pinoHttp as Options, stream] })],
    controllers: [ProbeController]
})
class ProbeModule {}

/** The roles are wired the same way: buffered Nest logger, nestjs-pino on Fastify, the 5xx filter. */
describe('ECS logging in a Nest Fastify application', () => {
    let app: NestFastifyApplication;

    beforeAll(async () => {
        app = await NestFactory.create<NestFastifyApplication>(ProbeModule, new FastifyAdapter(), {
            logger: loggingConfiguration({ LOG_LEVEL: 'info' }).nestLevels,
            bufferLogs: true,
            abortOnError: false
        });
        app.useLogger(app.get(PinoLogger));
        app.useGlobalFilters(new AllExceptionsFilter());
        await app.init();
        await app.getHttpAdapter().getInstance().ready();
    });
    afterAll(() => app.close());
    beforeEach(() => lines.splice(0));

    it('writes buffered Nest startup lines as ECS JSON', async () => {
        const fresh = await NestFactory.create<NestFastifyApplication>(ProbeModule, new FastifyAdapter(), {
            logger: loggingConfiguration({ LOG_LEVEL: 'info' }).nestLevels,
            bufferLogs: true,
            abortOnError: false
        });
        fresh.useLogger(fresh.get(PinoLogger));
        await fresh.init();
        await fresh.close();
        const startup = lines.find(line => line.context === 'NestFactory');
        expect(startup).toMatchObject({ 'log.level': 'info', 'service.name': 'open-bot-framework' });
        expect(startup?.['@timestamp']).toBeDefined();
    });

    it('logs application events with their fields and no per-request access line', async () => {
        const response = await app.inject({ method: 'GET', url: '/ok' });
        expect(response.statusCode).toBe(200);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({
            'log.level': 'info',
            message: 'handled',
            context: 'Probe',
            obf: { conversation_id: 'c1' }
        });
    });

    it('returns the Direct Line BotError and logs the 502 once with a redacted URL', async () => {
        const response = await app.inject({ method: 'GET', url: '/fail?t=SECRET' });
        expect(response.statusCode).toBe(502);
        expect(response.json()).toEqual({
            error: { code: 'BotError', message: 'Failed to send activity: bot returned an error' }
        });
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({
            'log.level': 'error',
            message: 'Bot delivery failed: ack_timeout',
            'event.reason': 'ack_timeout',
            'http.request.method': 'GET',
            'http.response.status_code': 502,
            'url.path': '/fail?t=[REDACTED]'
        });
        expect(JSON.stringify(lines)).not.toContain('SECRET');
    });

    it('logs readiness changes once, not every probe', () => {
        const readiness = new ReadinessLog();
        readiness.record({ redis: 'down' });
        readiness.record({ redis: 'ok' });
        expect(lines).toHaveLength(0);
        readiness.record({ redis: 'down' });
        readiness.record({ redis: 'down' });
        readiness.record({ redis: 'ok' });
        readiness.record({ redis: 'ok' });
        expect(lines.map(line => [line['log.level'], line.message])).toEqual([
            ['warn', 'Readiness check down: redis'],
            ['info', 'Readiness check recovered: redis']
        ]);
    });
});
