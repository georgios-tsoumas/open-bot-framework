import { Module } from '@nestjs/common';
import { OpenBotModule } from '../openbot/openbot.module';
import { HealthModule } from '../health/health.module';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import { AdaptiveSettingsService } from './adaptive-settings.service';
import { AdaptiveSettingsController } from './adaptive-settings.controller';

@Module({
    imports: [OpenBotModule, HealthModule],
    controllers: [DashboardController, AdaptiveSettingsController],
    providers: [DashboardService, AdaptiveSettingsService]
})
export class DashboardModule {}
