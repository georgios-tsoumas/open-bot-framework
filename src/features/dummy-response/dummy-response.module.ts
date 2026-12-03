import { Module } from '@nestjs/common';
import { DummyResponseService } from './dummy-response.service';

@Module({ providers: [DummyResponseService], exports: [DummyResponseService] })
export class DummyResponseModule {}
