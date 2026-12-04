import { Global, Module } from '@nestjs/common';
import { DispatchService } from './dispatch.service';
import { DispatchHealthService } from './dispatch-health.service';

@Global()
@Module({ providers: [DispatchService, DispatchHealthService], exports: [DispatchService, DispatchHealthService] })
export class DispatchModule {}
