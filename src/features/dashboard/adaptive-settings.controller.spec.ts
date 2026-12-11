import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AuthorizationService } from '../authorization/authorization.service';
import { OpenBotSecretService } from '../openbotsecret/openbotsecret.service';
import { AdaptiveSettingsController } from './adaptive-settings.controller';
import { AdaptiveSettingsService } from './adaptive-settings.service';

describe('advanced settings admin access', () => {
    let app: NestFastifyApplication;
    const jwt = new JwtService({ secret: 'isolated-settings-auth' });
    const read = jest.fn().mockResolvedValue({ revision: 1 });
    const save = jest.fn().mockResolvedValue({ revision: 2 });
    const url = '/api/dashboard/bots/00000000-0000-0000-0000-000000000001/advanced';
    const admin = () => ({ authorization: `Bearer ${jwt.sign({ sub: 'operator', role: 'admin' })}` });
    beforeAll(async () => {
        const module = await Test.createTestingModule({
            controllers: [AdaptiveSettingsController],
            providers: [
                { provide: AdaptiveSettingsService, useValue: { read, save } },
                {
                    provide: AuthorizationService,
                    useValue: new AuthorizationService(
                        jwt,
                        {} as OpenBotSecretService,
                        new ConfigService({ ADMIN_USERNAME: 'operator' })
                    )
                }
            ]
        }).compile();
        app = module.createNestApplication(new FastifyAdapter(), { logger: false });
        await app.init();
        await app.getHttpAdapter().getInstance().ready();
    });
    afterAll(async () => app.close());
    it('blocks anonymous, bot and Direct Line credentials from reading or writing', async () => {
        for (const token of ['', jwt.sign({ sub: 'site', conv: 'conversation' }), jwt.sign({ sub: 'bot-secret' })]) {
            for (const method of ['GET', 'PUT'] as const) {
                const result = await app.inject({
                    method,
                    url,
                    headers: { authorization: `Bearer ${token}` },
                    ...(method === 'PUT' ? { payload: { revision: 0, overrides: {}, acknowledged: true } } : {})
                });
                expect(result.statusCode).toBe(401);
            }
        }
        expect(read).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
    });
    it('allows authenticated review and explicit versioned saves', async () => {
        const result = await app.inject({
            method: 'PUT',
            url,
            headers: admin(),
            payload: { revision: 1, overrides: { minimumRate: 20, initialRate: 20 }, acknowledged: true }
        });
        expect(result.statusCode).toBe(200);
        expect(result.headers['cache-control']).toBe('no-store');
        expect(save).toHaveBeenLastCalledWith(
            '00000000-0000-0000-0000-000000000001',
            1,
            { minimumRate: 20, initialRate: 20 },
            true
        );
        const response = await app.inject({ method: 'GET', url, headers: admin() });
        expect(response.statusCode).toBe(200);
    });
    it('rejects unknown payload fields and invalid connection identifiers', async () => {
        expect(
            (await app.inject({ method: 'PUT', url, headers: admin(), payload: { revision: 1, arbitrary: true } }))
                .statusCode
        ).toBe(400);
        expect(
            (await app.inject({ method: 'GET', url: '/api/dashboard/bots/x:y/advanced', headers: admin() })).statusCode
        ).toBe(400);
    });
});
