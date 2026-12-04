import './apm';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { WorkerModule } from './worker.module';

async function bootstrap() {
    const app = await NestFactory.create<NestFastifyApplication>(WorkerModule, new FastifyAdapter());
    app.enableShutdownHooks();
    await app.listen(Number(process.env.PORT ?? 1988), process.env.BIND_HOST ?? '0.0.0.0');
}
void bootstrap();
