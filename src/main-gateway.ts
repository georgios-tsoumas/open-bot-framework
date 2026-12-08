// Keep first: starts the APM agent before any instrumented module is loaded
import './apm';
import { loggingConfiguration } from './logging';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { GatewayModule } from './gateway.module';
import { attachStackLifecycle } from './stack-lifecycle';
import { Logger } from 'nestjs-pino';
import { start } from './startup';

async function bootstrap() {
    const app = await NestFactory.create<NestFastifyApplication>(GatewayModule, new FastifyAdapter(), {
        logger: loggingConfiguration().nestLevels,
        // Hold startup lines until the ECS logger is attached; a failed start is reported by start()
        bufferLogs: true,
        abortOnError: false
    });
    app.useLogger(app.get(Logger));
    app.enableShutdownHooks();
    attachStackLifecycle(app);
    await app.listen(Number(process.env.PORT ?? 1987), process.env.BIND_HOST ?? '0.0.0.0');
}
start('gateway', bootstrap);
