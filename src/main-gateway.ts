import './apm';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { GatewayModule } from './gateway.module';

async function bootstrap() {
    const app = await NestFactory.create<NestFastifyApplication>(GatewayModule, new FastifyAdapter());
    app.enableShutdownHooks();
    await app.listen(Number(process.env.PORT ?? 1987), process.env.BIND_HOST ?? '0.0.0.0');
}
void bootstrap();
