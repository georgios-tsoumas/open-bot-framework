import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AuthorizationService } from '../authorization/authorization.service';
import { OpenBotSecretService } from '../openbotsecret/openbotsecret.service';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';

describe('operations API access', () => {
    let app: NestFastifyApplication;
    const jwt = new JwtService({ secret: 'isolated-dashboard-test-secret' });
    const read = jest.fn().mockResolvedValue({ sampledAt: 123, bots: [] });
    const admin = () => jwt.sign({ sub: 'operator', role: 'admin' });
    beforeAll(async () => {
        const module = await Test.createTestingModule({
            controllers: [DashboardController],
            providers: [
                { provide: DashboardService, useValue: { read } },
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
    it('rejects anonymous, Direct Line and bot credentials even with the correct signature', async () => {
        for (const token of ['', jwt.sign({ sub: 'site', conv: 'conversation' }), jwt.sign({ sub: 'bot-secret' })]) {
            const result = await app.inject({
                method: 'GET',
                url: '/api/dashboard',
                headers: { authorization: `Bearer ${token}` }
            });
            expect(result.statusCode).toBe(401);
        }
        expect(read).not.toHaveBeenCalled();
    });
    it('allows admins with bounded queries and no-store response caching', async () => {
        const result = await app.inject({
            method: 'GET',
            url: '/api/dashboard?minutes=5&botId=connection-1',
            headers: { authorization: `Bearer ${admin()}` }
        });
        expect(result.statusCode).toBe(200);
        expect(result.headers['cache-control']).toBe('no-store');
        expect(read).toHaveBeenLastCalledWith('connection-1', 5);
    });
    it('rejects arbitrary key paths and unbounded history requests', async () => {
        for (const query of ['minutes=100000', 'minutes=5&minutes=60', 'botId=x:y', 'botId=']) {
            const result = await app.inject({
                method: 'GET',
                url: `/api/dashboard?${query}`,
                headers: { authorization: `Bearer ${admin()}` }
            });
            expect(result.statusCode).toBe(400);
        }
    });
});
