import { BadRequestException } from '@nestjs/common';
import { Cache } from 'cache-manager';
import { Repository } from 'typeorm';
import { OpenBot } from '../../entities/openbot.entity';
import { OpenBotService } from './openbot.service';

describe('OpenBot testing mode', () => {
    let bot: OpenBot;
    const repository = { findOneBy: jest.fn(), save: jest.fn() };
    const cache = { del: jest.fn() };
    let service: OpenBotService;

    beforeEach(() => {
        jest.resetAllMocks();
        bot = Object.assign(new OpenBot(), {
            id: 'bot-id',
            handle: 'test-bot',
            endpoint: 'https://saved.example/events?keep=yes',
            useDummyEndpoint: false,
            schemaVersion: 'V1.3'
        });
        repository.findOneBy.mockImplementation(() => Promise.resolve(Object.assign(new OpenBot(), bot)));
        repository.save.mockImplementation((value: OpenBot) => {
            bot = value;
            return Promise.resolve(value);
        });
        cache.del.mockResolvedValue(undefined);
        service = new OpenBotService(repository as unknown as Repository<OpenBot>, cache as unknown as Cache);
    });

    it('retains the saved endpoint across enabling and disabling and invalidates the cache', async () => {
        const endpoint = bot.endpoint;
        expect(await service.update(bot.id, { useDummyEndpoint: true })).toMatchObject({
            endpoint,
            useDummyEndpoint: true
        });
        expect(await service.update(bot.id, { useDummyEndpoint: false })).toMatchObject({
            endpoint,
            useDummyEndpoint: false
        });
        expect(cache.del).toHaveBeenCalledTimes(2);
        expect(cache.del).toHaveBeenLastCalledWith('test-bot');
    });

    it('requires an endpoint when leaving testing mode', async () => {
        bot.useDummyEndpoint = true;
        bot.endpoint = '';
        await expect(service.update(bot.id, { useDummyEndpoint: false })).rejects.toBeInstanceOf(BadRequestException);
        expect(repository.save).not.toHaveBeenCalled();
        expect(
            await service.update(bot.id, { useDummyEndpoint: false, endpoint: 'https://new.example' })
        ).toMatchObject({ endpoint: 'https://new.example', useDummyEndpoint: false });
    });

    it('defaults new bots to external delivery and allows an empty endpoint only in testing mode', async () => {
        expect(
            await service.create({ handle: 'new-bot', endpoint: 'https://bot.example', schemaVersion: 'V1.3' })
        ).toMatchObject({ useDummyEndpoint: false });
        await expect(service.create({ handle: 'new-bot', endpoint: '', schemaVersion: 'V1.3' })).rejects.toBeInstanceOf(
            BadRequestException
        );
        expect(
            await service.create({ handle: 'new-bot', endpoint: '', schemaVersion: 'V1.3', useDummyEndpoint: true })
        ).toMatchObject({ endpoint: '', useDummyEndpoint: true });
    });
});
