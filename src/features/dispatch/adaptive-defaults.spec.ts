import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { AdaptiveDelivery } from './adaptive-delivery';

const controller = (values: Record<string, unknown> = {}) =>
    new AdaptiveDelivery({} as Redis, new ConfigService(values), 'defaults-test');

it('enables guarded recovery with only BOT_ADAPTIVE_ENABLED', () => {
    const adaptive = controller({ BOT_ADAPTIVE_ENABLED: 'true' });
    expect(adaptive.enabled).toBe(true);
    expect(adaptive.strategy).toBe('errors');
    expect(adaptive.guardEnabled).toBe(true);
    expect(adaptive.initialRate).toBe(8);
    expect(adaptive.windowMs).toBe(2000);
    expect(adaptive.slowReplyGraceMs).toBe(15000);
    expect(adaptive.replyTimeoutMs).toBe(30000);
    expect(adaptive.capacityTtlMs).toBe(300000);
});

it('keeps adaptive delivery and its guard inactive without the opt-in flag', () => {
    expect(controller().enabled).toBe(false);
    expect(controller().guardEnabled).toBe(false);
    expect(controller({ BOT_ADAPTIVE_GUARD_ENABLED: 'true' }).guardEnabled).toBe(false);
});

it('preserves explicit error-only and legacy latency rollback settings', () => {
    const errorOnly = controller({ BOT_ADAPTIVE_ENABLED: 'true', BOT_ADAPTIVE_GUARD_ENABLED: 'false' });
    expect(errorOnly.enabled).toBe(true);
    expect(errorOnly.guardEnabled).toBe(false);
    const legacy = controller({ BOT_ADAPTIVE_ENABLED: 'true', BOT_ADAPTIVE_STRATEGY: 'latency' });
    expect(legacy.strategy).toBe('latency');
    expect(legacy.guardEnabled).toBe(false);
});
