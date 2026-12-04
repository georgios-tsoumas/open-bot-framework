import { Module } from '@nestjs/common';
import { RuntimeModule } from './runtime.module';
import { DispatchModule } from './features/dispatch/dispatch.module';
import { DispatchWorkerService } from './features/dispatch/dispatch-worker.service';
import { ActivityStoreService } from './features/directline/activity-store.service';

@Module({ imports: [RuntimeModule, DispatchModule], providers: [DispatchWorkerService, ActivityStoreService] })
export class WorkerModule {}
