import { BadRequestException, Body, Controller, Get, Header, Param, Put, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../guards/jwt-auth.guard';
import { AdaptiveSettingsService } from './adaptive-settings.service';

@Controller('api/dashboard/bots/:botId/advanced')
@UseGuards(JwtAuthGuard)
export class AdaptiveSettingsController {
    constructor(private readonly settings: AdaptiveSettingsService) {}
    private id(value: string) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
            throw new BadRequestException('Invalid bot connection');
        return value;
    }
    @Get()
    @Header('Cache-Control', 'no-store')
    read(@Param('botId') id: string) {
        return this.settings.read(this.id(id));
    }
    @Put()
    @Header('Cache-Control', 'no-store')
    save(
        @Param('botId') id: string,
        @Body() body: { revision?: unknown; overrides?: unknown; acknowledged?: unknown }
    ) {
        if (
            !body ||
            typeof body !== 'object' ||
            Array.isArray(body) ||
            Object.keys(body).some(k => !['revision', 'overrides', 'acknowledged'].includes(k))
        )
            throw new BadRequestException('Invalid settings payload');
        return this.settings.save(this.id(id), body.revision, body.overrides, body.acknowledged);
    }
}
