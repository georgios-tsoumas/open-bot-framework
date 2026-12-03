import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { OpenBotDto, UpdateOpenBotDto } from './openbot.dto';

describe('OpenBot dummy endpoint validation', () => {
    it('requires an endpoint unless dummy responses are explicitly enabled', async () => {
        const data = { handle: 'test-bot', endpoint: '' };
        expect(await validate(plainToInstance(OpenBotDto, data))).not.toHaveLength(0);
        expect(await validate(plainToInstance(OpenBotDto, { ...data, useDummyEndpoint: true }))).toHaveLength(0);
        expect(await validate(plainToInstance(OpenBotDto, { ...data, endpoint: 'https://bot.example' }))).toHaveLength(
            0
        );
    });

    it.each(['true', 'false', 1, null])('rejects a non-boolean flag: %s', async value => {
        expect(
            await validate(
                plainToInstance(OpenBotDto, {
                    handle: 'test-bot',
                    endpoint: 'https://bot.example',
                    useDummyEndpoint: value
                })
            )
        ).not.toHaveLength(0);
        expect(await validate(plainToInstance(UpdateOpenBotDto, { useDummyEndpoint: value }))).not.toHaveLength(0);
    });

    it('allows flag-only updates but rejects non-string endpoint values', async () => {
        expect(await validate(plainToInstance(UpdateOpenBotDto, { useDummyEndpoint: false }))).toHaveLength(0);
        expect(await validate(plainToInstance(UpdateOpenBotDto, { endpoint: null }))).not.toHaveLength(0);
    });
});
