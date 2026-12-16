import { DataSource } from 'typeorm';
import Redis from 'ioredis';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { OpenBot, OpenBotSecret } from '../../entities/openbot.entity';
import { AdaptiveSettings } from '../../entities/adaptive-settings.entity';
import { AdaptiveSettingsService } from './adaptive-settings.service';
import { AdaptiveDelivery } from '../dispatch/adaptive-delivery';
import { AddAdaptiveSettings1797030000000 } from '../../../migrations/1797030000000-AddAdaptiveSettings';

const integration = process.env.OBF_TEST_SETTINGS_POSTGRES && process.env.OBF_TEST_REDIS_URI ? describe : describe.skip;
integration('durable advanced settings', () => {
    let db: DataSource, redis: Redis, service: AdaptiveSettingsService, bot: OpenBot, prefix: string;
    beforeAll(async () => {
        const url = new URL(process.env.OBF_TEST_SETTINGS_POSTGRES!);
        if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/obf_settings_fixture')
            throw new Error('Dedicated loopback fixture database required');
        db = await new DataSource({
            type: 'postgres',
            url: url.href,
            entities: [OpenBot, OpenBotSecret, AdaptiveSettings],
            synchronize: true
        }).initialize();
        const runner = db.createQueryRunner();
        await runner.connect();
        await runner.dropTable('adaptive_settings');
        await runner.startTransaction();
        try {
            await new AddAdaptiveSettings1797030000000().up(runner);
            await new AddAdaptiveSettings1797030000000().up(runner);
            await runner.commitTransaction();
        } catch (error) {
            await runner.rollbackTransaction();
            throw error;
        } finally {
            await runner.release();
        }
        redis = new Redis(process.env.OBF_TEST_REDIS_URI!);
    });
    beforeEach(async () => {
        prefix = `obf-settings-db-${randomUUID()}`;
        service = new AdaptiveSettingsService(
            db,
            redis,
            new ConfigService({ DISPATCH_PREFIX: prefix, ADMIN_USERNAME: 'fixture-admin' })
        );
        bot = await db
            .getRepository(OpenBot)
            .save(db.getRepository(OpenBot).create({ handle: randomUUID(), endpoint: 'http://isolated.invalid/bot' }));
    });
    afterEach(async () => {
        service.onModuleDestroy();
        await db.getRepository(OpenBot).delete(bot.id);
        const keys = await redis.keys(`${prefix}:*`);
        if (keys.length) await redis.del(...keys);
    });
    afterAll(async () => {
        await redis.quit();
        await db.destroy();
    });
    it('saves durable revisions, detects concurrent edits and restores configuration after Redis loss', async () => {
        expect((await service.read(bot.id)).revision).toBe(0);
        const results = await Promise.allSettled([
            service.save(bot.id, 0, { enabled: true, discoveryBoostPercent: 45 }, true),
            service.save(bot.id, 0, { enabled: true, discoveryBoostPercent: 50 }, true)
        ]);
        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        const failed = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
        expect(failed.reason).toMatchObject({ status: 409 });
        const saved = await service.read(bot.id);
        expect(saved.history[0].actor).toBe('fixture-admin');
        expect(saved.history[0].effective).toEqual(saved.effective);
        const key = `${new AdaptiveDelivery(redis, new ConfigService(), prefix).key({ botConnectionId: bot.id, endpoint: bot.endpoint })}:settings`;
        await redis.del(key);
        expect((await service.read(bot.id)).runtimeRevision).toBe(0);
        await service.sync();
        expect((await service.read(bot.id)).runtimeRevision).toBe(1);
        const reset = await service.save(bot.id, 1, {}, true);
        expect(reset.revision).toBe(2);
        expect(reset.effective).toEqual(reset.defaults);
        await expect(service.save(bot.id, 1, {}, true)).rejects.toMatchObject({ status: 409 });
    });
    it('persists the selected controller and its settings for a fresh worker', async () => {
        await expect(service.save(bot.id, 0, { controller: 'unknown' }, true)).rejects.toMatchObject({ status: 400 });
        await expect(service.save(bot.id, 0, { capacitorFilterSeconds: 0 }, true)).rejects.toMatchObject({
            status: 400
        });
        const overrides = {
            enabled: true,
            controller: 'capacitor',
            requiredReplyTypes: ['message', 'invoke'],
            requiredReplyEvents: ['webchat/join'],
            replyTimeoutMs: 89000,
            capacitorResistanceSeconds: 7,
            capacitorFuseThreshold: 0,
            capacitorFuseWindowSeconds: 15
        };
        await service.save(bot.id, 0, overrides, true);
        const current = await service.read(bot.id);
        expect(current.fields).toMatchObject({
            capacitorFuseThreshold: { default: 20 },
            capacitorFuseWindowSeconds: { default: 10 }
        });
        expect(current.effective).toMatchObject(overrides);
        expect(current.history[0].overrides).toEqual(overrides);
        const worker = new AdaptiveDelivery(redis, new ConfigService(), prefix);
        expect(await worker.tuningFor({ botConnectionId: bot.id, endpoint: bot.endpoint })).toMatchObject(overrides);
        const restored = await service.save(bot.id, 1, { enabled: true }, true);
        expect(restored.effective.controller).toBe('operator');
    });
    it('validates writes and cascades stored configuration when the bot is removed', async () => {
        await expect(service.save(bot.id, 0, { minimumRate: 9 }, true)).rejects.toMatchObject({ status: 400 });
        await expect(service.save(bot.id, 0, {}, false)).rejects.toMatchObject({ status: 400 });
        await service.save(bot.id, 0, { enabled: true }, true);
        await db.getRepository(OpenBot).delete(bot.id);
        expect(await db.getRepository(AdaptiveSettings).findOneBy({ bot: { id: bot.id } })).toBeNull();
    });
    it('does not let an incomplete endpoint prevent synchronization of other connections', async () => {
        await service.save(bot.id, 0, { enabled: true }, true);
        await db.getRepository(OpenBot).update(bot.id, { endpoint: '' });
        expect((await service.read(bot.id)).editable).toBe(false);
        await expect(service.save(bot.id, 1, {}, true)).rejects.toMatchObject({ status: 400 });
        const other = await db
            .getRepository(OpenBot)
            .save(
                db.getRepository(OpenBot).create({ handle: randomUUID(), endpoint: 'http://isolated.invalid/other' })
            );
        try {
            await service.save(other.id, 0, { enabled: true }, true);
            const keys = await redis.keys(`${prefix}:*`);
            if (keys.length) await redis.del(...keys);
            await service.sync();
            expect((await service.read(other.id)).runtimeRevision).toBe(1);
        } finally {
            await db.getRepository(OpenBot).delete(other.id);
        }
    });
});
