import {
    BadRequestException,
    ConflictException,
    Inject,
    Injectable,
    NotFoundException,
    OnModuleDestroy,
    OnModuleInit
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import Redis from 'ioredis';
import { AdaptiveSettings } from '../../entities/adaptive-settings.entity';
import { OpenBot } from '../../entities/openbot.entity';
import { AdaptiveDelivery } from '../dispatch/adaptive-delivery';
import { AdaptiveTuning, tuningDefaults, tuningFields, validateTuning } from '../dispatch/adaptive-tuning';
import { REDIS_CLIENT } from '../redis/redis.constants';

@Injectable()
export class AdaptiveSettingsService implements OnModuleInit, OnModuleDestroy {
    private timer?: NodeJS.Timeout;
    private syncing = false;
    private readonly adaptive: AdaptiveDelivery;
    constructor(
        private readonly db: DataSource,
        @Inject(REDIS_CLIENT) private readonly redis: Redis,
        private readonly config: ConfigService
    ) {
        this.adaptive = new AdaptiveDelivery(redis, config, config.get('DISPATCH_PREFIX') || 'obf-v2-kafka');
    }
    onModuleInit() {
        this.timer = setInterval(() => void this.sync().catch(() => undefined), 5000);
        this.timer.unref();
        void this.sync().catch(() => undefined);
    }
    onModuleDestroy() {
        clearInterval(this.timer);
    }
    private key(bot: OpenBot) {
        return `${this.adaptive.key({ botConnectionId: bot.id, endpoint: bot.endpoint })}:settings`;
    }
    private addressable(bot: OpenBot) {
        if (bot.useDummyEndpoint) return false;
        try {
            return ['http:', 'https:'].includes(new URL(bot.endpoint).protocol);
        } catch {
            return false;
        }
    }
    private async publish(row: AdaptiveSettings) {
        return this.redis.eval(
            `local old=redis.call('GET',KEYS[1]); if old and cjson.decode(old).revision>=tonumber(ARGV[1]) then return 0 end; redis.call('SET',KEYS[1],ARGV[2]); return 1`,
            1,
            this.key(row.bot),
            row.revision,
            JSON.stringify({ revision: row.revision, overrides: row.overrides })
        );
    }
    async sync() {
        if (this.syncing) return;
        this.syncing = true;
        try {
            // Paginate so a larger installation is not silently left unsynchronized.
            for (let skip = 0; ; skip += 100) {
                const rows = await this.db
                    .getRepository(AdaptiveSettings)
                    .find({ relations: { bot: true }, order: { id: 'ASC' }, skip, take: 100 });
                for (const row of rows) {
                    // A connection edited into a dummy or incomplete endpoint must not block other bots.
                    if (this.addressable(row.bot)) await this.publish(row);
                }
                if (rows.length < 100) break;
            }
        } finally {
            this.syncing = false;
        }
    }
    async read(botId: string) {
        const bot = await this.db.getRepository(OpenBot).findOneBy({ id: botId });
        if (!bot) throw new NotFoundException('Bot connection not found');
        const row = await this.db.getRepository(AdaptiveSettings).findOneBy({ bot: { id: botId } });
        const defaults = tuningDefaults(this.config);
        let runtimeRevision: number | null = null;
        try {
            const raw = await this.redis.get(this.key(bot));
            runtimeRevision = raw ? (JSON.parse(raw) as { revision: number }).revision : 0;
        } catch {
            /* Database save remains durable when propagation is unavailable. */
        }
        return {
            botId,
            revision: row?.revision ?? 0,
            runtimeRevision,
            defaults,
            overrides: row?.overrides ?? {},
            effective: { ...defaults, ...row?.overrides },
            fields: this.adaptive.operatorEnabled
                ? Object.fromEntries(
                      Object.entries(tuningFields).filter(([key]) =>
                          [
                              'capacitorFuseThreshold',
                              'capacitorFuseWindowSeconds',
                              'capacitorFilterSeconds',
                              'capacitorResistanceSeconds',
                              'capacitorReleaseSeconds',
                              'capacitorHeadroomPercent',
                              'fixedRate',
                              'minimumRate',
                              'initialRate',
                              'replyTimeoutMs',
                              'maxPending',
                              'emergencyProtectionMs'
                          ].includes(key)
                      )
                  )
                : Object.fromEntries(
                      Object.entries(tuningFields).filter(
                          ([key]) => key !== 'emergencyProtectionMs' && !key.startsWith('capacitor')
                      )
                  ),
            history: row?.history ?? [],
            propagationMs: 6000,
            editable: this.adaptive.liveSettingsEnabled && this.addressable(bot),
            restartOnly: {
                strategy: this.adaptive.strategy,
                deploymentEndpointRate: Number(this.config.get('BOT_DISPATCH_RATE_PER_SECOND') ?? 0),
                observationWindowMs: this.adaptive.windowMs,
                retentionMs: this.adaptive.retentionMs
            },
            warning: 'Do NOT change these settings unless you know what you are doing.'
        };
    }
    async save(botId: string, revision: unknown, values: unknown, acknowledged: unknown) {
        if (acknowledged !== true) throw new BadRequestException('Acknowledge the advanced-settings warning');
        if (!Number.isSafeInteger(revision) || (revision as number) < 0)
            throw new BadRequestException('Invalid settings revision');
        if (!this.adaptive.liveSettingsEnabled)
            throw new BadRequestException('Live tuning requires the operator or equilibrium policy');
        let overrides: Partial<AdaptiveTuning>;
        try {
            overrides = validateTuning(values, tuningDefaults(this.config));
            if (!this.adaptive.operatorEnabled && overrides.controller !== undefined)
                throw new Error('This deployment uses a legacy strategy');
        } catch (error) {
            throw new BadRequestException((error as Error).message);
        }
        const row = await this.db.transaction(async manager => {
            // Lock the existing bot, including first-save races when no settings row exists yet.
            const bot = await manager.findOne(OpenBot, { where: { id: botId }, lock: { mode: 'pessimistic_write' } });
            if (!bot) throw new NotFoundException('Bot connection not found');
            if (bot.useDummyEndpoint) throw new BadRequestException('Dummy connections bypass adaptive delivery');
            if (!this.addressable(bot)) throw new BadRequestException('A valid HTTP bot endpoint is required');
            const repo = manager.getRepository(AdaptiveSettings);
            const previous = await repo.findOneBy({ bot: { id: botId } });
            if ((previous?.revision ?? 0) !== revision)
                throw new ConflictException('Settings changed in another session. Reload before saving.');
            const next = repo.create({
                ...previous,
                bot,
                revision: revision + 1,
                overrides,
                history: [
                    ...(previous?.history ?? []),
                    {
                        revision: revision + 1,
                        at: new Date().toISOString(),
                        actor: String(this.config.get('ADMIN_USERNAME') || 'admin'),
                        overrides,
                        effective: { ...tuningDefaults(this.config), ...overrides }
                    }
                ].slice(-20)
            });
            return repo.save(next);
        });
        try {
            await this.publish(row);
        } catch {
            /* Periodic synchronization retries this persisted revision. */
        }
        return this.read(botId);
    }
}
