import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { AdaptiveDelivery } from './adaptive-delivery';

const controller = (values: Record<string, unknown> = {}) =>
    new AdaptiveDelivery({} as Redis, new ConfigService(values), 'defaults-test');

it('enables guarded recovery with only BOT_ADAPTIVE_ENABLED', () => {
    const adaptive = controller({ BOT_ADAPTIVE_ENABLED: 'true' });
    expect(adaptive.enabled).toBe(true);
    expect(adaptive.strategy).toBe('operator');
    expect(adaptive.operatorEnabled).toBe(true);
    expect(adaptive.guardEnabled).toBe(true);
    expect(adaptive.initialRate).toBe(20);
    expect(adaptive.minimumRate).toBe(10);
    expect(adaptive.windowMs).toBe(2000);
    expect(adaptive.slowReplyGraceMs).toBe(15000);
    expect(adaptive.replyTimeoutMs).toBe(120000);
    expect(adaptive.capacityTtlMs).toBe(300000);
});

it('keeps adaptive delivery and its guard inactive without the opt-in flag', () => {
    expect(controller().enabled).toBe(false);
    expect(controller().guardEnabled).toBe(false);
    expect(controller({ BOT_ADAPTIVE_GUARD_ENABLED: 'true' }).guardEnabled).toBe(false);
});

it('does not require or obey the obsolete experimental flag', () => {
    expect(
        controller({ BOT_ADAPTIVE_ENABLED: 'true', BOT_ADAPTIVE_EQUILIBRIUM_EXPERIMENT: 'false' }).operatorEnabled
    ).toBe(true);
});

it('preserves explicit error-only and legacy latency rollback settings', () => {
    const errorOnly = controller({
        BOT_ADAPTIVE_ENABLED: 'true',
        BOT_ADAPTIVE_STRATEGY: 'errors',
        BOT_ADAPTIVE_GUARD_ENABLED: 'false'
    });
    expect(errorOnly.enabled).toBe(true);
    expect(errorOnly.guardEnabled).toBe(false);
    const legacy = controller({ BOT_ADAPTIVE_ENABLED: 'true', BOT_ADAPTIVE_STRATEGY: 'latency' });
    expect(legacy.strategy).toBe('latency');
    expect(legacy.guardEnabled).toBe(false);
});

it('raises old initial-rate settings to the floor and permits a higher shared floor', () => {
    expect(controller({ BOT_ADAPTIVE_INITIAL_RATE: 8 }).initialRate).toBe(10);
    expect(controller({ BOT_ADAPTIVE_MIN_RATE: 20 }).initialRate).toBe(20);
    expect(() => controller({ BOT_ADAPTIVE_MIN_RATE: 9 })).toThrow('Invalid BOT_ADAPTIVE_MIN_RATE');
});

it('rejects invalid emergency protection durations at startup', () => {
    expect(() => controller({ BOT_ADAPTIVE_EMERGENCY_PROTECTION_MS: 0 })).toThrow(
        'Invalid BOT_ADAPTIVE_EMERGENCY_PROTECTION_MS'
    );
});
