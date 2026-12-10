import { Module } from '@nestjs/common';
import { OpenBotModule } from '../openbot/openbot.module';
import { HealthModule } from '../health/health.module';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';

@Module({ imports: [OpenBotModule, HealthModule], controllers: [DashboardController], providers: [DashboardService] })
export class DashboardModule {}
