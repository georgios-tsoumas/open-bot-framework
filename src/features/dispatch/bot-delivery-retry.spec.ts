import { ConfigService } from '@nestjs/config';
import { BotDeliveryRetry } from './bot-delivery-retry';

const policy = new BotDeliveryRetry(new ConfigService());
describe('bot delivery retry policy', () => {
    it.each([429, 500, 502, 503, 504, 599])('retries HTTP %i', status => {
        expect(policy.retryable({ isAxiosError: true, response: { status } })).toBe(true);
    });
    it.each([200, 301, 400, 401, 403, 404, 408, 409, 422])('does not retry HTTP %i', status => {
        expect(policy.retryable({ isAxiosError: true, response: { status } })).toBe(false);
    });
    it.each([
        'ECONNRESET',
        'ECONNREFUSED',
        'ECONNABORTED',
        'ETIMEDOUT',
        'EPIPE',
        'EAI_AGAIN',
        'ENETUNREACH',
        'EHOSTUNREACH'
    ])('retries transient %s even with ambiguous delivery', code => {
        expect(policy.retryable({ isAxiosError: true, code })).toBe(true);
    });
    it.each(['ERR_INVALID_URL', 'CERT_HAS_EXPIRED', 'ENOTFOUND', 'ERR_BAD_RESPONSE'])(
        'does not blindly retry permanent %s',
        code => {
            expect(policy.retryable({ isAxiosError: true, code })).toBe(false);
        }
    );
    it('uses exponentially increasing equal jitter with a cap', () => {
        expect(policy.maxAttempts).toBe(4);
        expect([1, 2, 3, 10].map(n => policy.delay(n, undefined, 0, 0))).toEqual([250, 500, 1000, 2500]);
        expect([1, 2, 3, 10].map(n => policy.delay(n, undefined, 0, 1))).toEqual([500, 1000, 2000, 5000]);
        expect(policy.delay(1, undefined, 0, 0.5)).toBe(375);
    });
    it('never caps a valid Retry-After below the bot requirement', () => {
        const now = Date.parse('2026-12-08T10:00:00Z');
        expect(policy.delay(1, '120', now, 0)).toBe(120000);
        expect(policy.delay(1, 'Tue, 08 Dec 2026 10:02:00 GMT', now, 0)).toBe(120000);
        expect(policy.delay(1, 'bad', now, 0)).toBe(250);
    });
    it('validates configuration and allows one attempt to disable retries', () => {
        expect(new BotDeliveryRetry(new ConfigService({ BOT_DELIVERY_MAX_ATTEMPTS: '1' })).maxAttempts).toBe(1);
        expect(() => new BotDeliveryRetry(new ConfigService({ BOT_DELIVERY_MAX_ATTEMPTS: '0' }))).toThrow();
        expect(() => new BotDeliveryRetry(new ConfigService({ BOT_DELIVERY_RETRY_MAX_MS: '100' }))).toThrow();
    });
});
