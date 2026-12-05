import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { EndpointDispatchLimiter, retryAfterMilliseconds } from './endpoint-dispatch-limiter';

describe('endpoint dispatch configuration and feedback', () => {
    it('parses seconds and HTTP dates without treating malformed values as a delay', () => {
        const now = Date.parse('2026-12-04T12:00:00Z');
        expect(retryAfterMilliseconds('3', now)).toBe(3000);
        expect(retryAfterMilliseconds('Fri, 04 Dec 2026 12:00:05 GMT', now)).toBe(5000);
        for (const value of [undefined, [], 'invalid', '-1', '0', '999999999999999999999'])
            expect(retryAfterMilliseconds(value, now)).toBe(0);
        expect(retryAfterMilliseconds('Fri, 04 Dec 2026 11:59:59 GMT', now)).toBe(0);
    });

    it.each(['-1', 'NaN', '1.5', 'Infinity'])('rejects invalid rate %s at startup', value => {
        expect(
            () =>
                new EndpointDispatchLimiter(
                    {} as Redis,
                    new ConfigService({ BOT_DISPATCH_RATE_PER_SECOND: value }),
                    'test'
                )
        ).toThrow('BOT_DISPATCH_RATE_PER_SECOND');
    });

    it('uses the same budget for equivalent URLs and keeps separate endpoint paths separate', () => {
        const limiter = new EndpointDispatchLimiter({} as Redis, new ConfigService(), 'test');
        expect(limiter.key('http://EXAMPLE.com:80/bot#fragment')).toBe(limiter.key('http://example.com/bot'));
        expect(limiter.key('http://example.com/bot')).not.toBe(limiter.key('http://example.com/other'));
    });

    it('does not interpret other bot errors as explicit overload feedback', async () => {
        const evalMock = jest.fn();
        const limiter = new EndpointDispatchLimiter(
            { eval: evalMock } as unknown as Redis,
            new ConfigService(),
            'test'
        );
        expect(await limiter.feedback('http://example.com', 400, '10')).toBe(false);
        expect(await limiter.feedback('http://example.com', undefined, undefined)).toBe(false);
        expect(evalMock).not.toHaveBeenCalled();
    });
});
