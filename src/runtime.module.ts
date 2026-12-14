import { version } from '../package.json';
import { Controller, Get, Inject, Module, Res, Optional } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { FastifyReply } from 'fastify';
import Redis from 'ioredis';
import { RedisModule } from './features/redis/redis.module';
import { REDIS_CLIENT, REDIS_SUBSCRIBER } from './features/redis/redis.constants';
import { DrainStateService } from './features/health/drain-state.service';
import { SocketLoadService } from './features/health/socket-load.service';
import { DispatchHealthService } from './features/dispatch/dispatch-health.service';
import { ProcessLoadService } from './features/health/process-load.service';
import { ReadinessLog } from './features/health/readiness-log';
import { LoggerModule } from 'nestjs-pino';
import { loggerParams } from './logging';

@Controller('health')
export class RuntimeHealthController {
    private readonly readiness = new ReadinessLog();

    constructor(
        @Inject(REDIS_CLIENT) private readonly redis: Redis,
        @Inject(REDIS_SUBSCRIBER) private readonly subscriber: Redis,
        private readonly drain: DrainStateService,
        private readonly sockets: SocketLoadService,
        @Optional() private readonly dispatchHealth?: DispatchHealthService,
        @Optional() private readonly processLoad?: ProcessLoadService
    ) {}
    @Get() live() {
        return { status: 'ok', version };
    }
    @Get('ready') ready(@Res({ passthrough: true }) reply: FastifyReply) {
        const healthy =
            !this.drain.isDraining() &&
            this.redis.status === 'ready' &&
            this.subscriber.status === 'ready' &&
            (this.dispatchHealth?.ready() ?? true);
        // A draining role is expected to lose its dependencies; only unplanned changes are logged.
        if (!this.drain.isDraining())
            this.readiness.record({
                redis: this.redis.status === 'ready',
                subscriber: this.subscriber.status === 'ready',
                ...(this.dispatchHealth ? { dispatch: this.dispatchHealth.ready() } : {})
            });
        reply.status(healthy ? 200 : 503);
        return { status: healthy ? 'ok' : 'unavailable' };
    }
    @Get('load') load(@Res({ passthrough: true }) reply: FastifyReply) {
        const result = this.ready(reply);
        const full = this.sockets.isFull();
        if (full) reply.status(503);
        const worker = this.dispatchHealth?.workerLoad?.();
        return {
            status: result.status === 'ok' && full ? 'full' : result.status,
            sockets: this.sockets.count(),
            maxSockets: this.sockets.maxSockets,
            ...this.sockets.metrics(),
            role: worker ? 'worker' : 'gateway',
            sampledAt: new Date().toISOString(),
            process: this.processLoad?.snapshot(),
            gateway: worker ? undefined : this.sockets.capacity(),
            worker
        };
    }
}

@Module({
    imports: [
        ConfigModule.forRoot({ envFilePath: ['.env.local', '.env'], isGlobal: true }),
        LoggerModule.forRoot(loggerParams()),
        RedisModule,
        JwtModule.registerAsync({
            imports: [ConfigModule],
            inject: [ConfigService],
            global: true,
            useFactory: (config: ConfigService) => ({ secret: config.getOrThrow<string>('JWT_SECRET') })
        })
    ],
    controllers: [RuntimeHealthController],
    providers: [DrainStateService, SocketLoadService, ProcessLoadService],
    exports: [DrainStateService, SocketLoadService]
})
export class RuntimeModule {}
