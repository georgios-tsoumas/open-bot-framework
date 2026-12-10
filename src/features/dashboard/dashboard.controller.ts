import { BadRequestException, Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../guards/jwt-auth.guard';
import { DashboardService } from './dashboard.service';

@Controller('api/dashboard')
@UseGuards(JwtAuthGuard)
export class DashboardController {
    constructor(private readonly dashboard: DashboardService) {}

    @Get()
    @Header('Cache-Control', 'no-store')
    read(@Query('botId') botId?: string, @Query('minutes') duration?: string) {
        if (botId !== undefined && (typeof botId !== 'string' || !/^[\w-]{1,128}$/.test(botId)))
            throw new BadRequestException('Invalid bot connection');
        if (duration !== undefined && !['5', '15', '60'].includes(duration))
            throw new BadRequestException('minutes must be 5, 15 or 60');
        return this.dashboard.read(botId, Number(duration || 15));
    }
}
