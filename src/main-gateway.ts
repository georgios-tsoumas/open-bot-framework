import { loggingConfiguration } from './logging';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { GatewayModule } from './gateway.module';
import { attachStackLifecycle } from './stack-lifecycle';

async function bootstrap() {
    const app = await NestFactory.create<NestFastifyApplication>(GatewayModule, new FastifyAdapter(), {
        logger: loggingConfiguration().nestLevels
    });
    app.enableShutdownHooks();
    attachStackLifecycle(app);
    await app.listen(Number(process.env.PORT ?? 1987), process.env.BIND_HOST ?? '0.0.0.0');
}
void bootstrap();
