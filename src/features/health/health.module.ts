import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { DrainStateService } from './drain-state.service';
import { SocketLoadService } from './socket-load.service';
import { ProcessLoadService } from './process-load.service';
import { StackHealthService } from './stack-health.service';

@Module({
    controllers: [HealthController],
    providers: [DrainStateService, SocketLoadService, ProcessLoadService, StackHealthService],
    exports: [DrainStateService, SocketLoadService, ProcessLoadService, StackHealthService]
})
export class HealthModule {}
