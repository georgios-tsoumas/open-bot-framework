import { ConfigService } from '@nestjs/config';
import { tuningDefaults, tuningFields, validateTuning, requiresReply, tracksReplies } from './adaptive-tuning';
import { initialModel } from './adaptive-policy';
import { initialEquilibrium, paceEquilibrium } from './equilibrium-policy';

describe('advanced tuning validation', () => {
    const defaults = tuningDefaults();
    it('starts with no required activities and matches exact types or named events only', () => {
        expect(defaults.replyTimeoutMs).toBe(120000);
        expect(tracksReplies(defaults)).toBe(false);
        expect(requiresReply(defaults, { type: 'message' })).toBe(false);
        const rules = {
            ...defaults,
            ...validateTuning({ requiredReplyTypes: ['invoke'], requiredReplyEvents: ['webchat/join'] }, defaults)
        };
        expect(requiresReply(rules, { type: 'invoke' })).toBe(true);
        expect(requiresReply(rules, { type: 'event', name: 'webchat/join' })).toBe(true);
        expect(requiresReply(rules, { type: 'message', name: 'webchat/join' })).toBe(false);
        expect(requiresReply(rules, { type: 'event', name: 'webchat/reaction' })).toBe(false);
        expect(requiresReply(rules, { type: 'event', name: 'WEBCHAT/JOIN' })).toBe(false);
        expect(requiresReply({ ...rules, requiredReplyTypes: ['event'] }, { type: 'event' })).toBe(true);
    });
    it('matches every default and supports clearing all overrides', () => {
        expect(validateTuning({}, defaults)).toEqual({});
        expect(defaults.emergencyProtectionMs).toBe(120000);
        expect(
            tuningDefaults(new ConfigService({ BOT_ADAPTIVE_EMERGENCY_PROTECTION_MS: '45000' })).emergencyProtectionMs
        ).toBe(45000);
        expect(validateTuning(defaults, defaults)).toEqual(defaults);
        expect(
            tuningDefaults(new ConfigService({ BOT_ADAPTIVE_ENABLED: true, BOT_ADAPTIVE_MIN_RATE: 20 })).minimumRate
        ).toBe(20);
    });
    it.each(Object.keys(tuningFields))('rejects non-finite/out-of-range %s', key => {
        const field = tuningFields[key as keyof typeof tuningFields];
        for (const value of [NaN, Infinity, field.min - 1, field.max + 1, '12', null])
            expect(() => validateTuning({ [key]: value }, defaults)).toThrow();
    });
    it('rejects unknown keys, ambiguous booleans and incompatible ranges', () => {
        for (const value of [
            [],
            null,
            { enabled: 'true' },
            { arbitrary: 1 },
            { requiredReplyTypes: 'event' },
            { requiredReplyTypes: ['typing'] },
            { requiredReplyEvents: [''] },
            { requiredReplyEvents: [false] },
            { requiredReplyEvents: [' webchat/join'] },
            { requiredReplyEvents: Array<string>(65).fill('foo') },
            { capacitorFuseThreshold: -1 },
            { capacitorFuseThreshold: 0.5 },
            { capacitorFuseThreshold: 10001 },
            { capacitorFuseWindowSeconds: 0 },
            { capacitorFuseWindowSeconds: 1.5 },
            { capacitorFuseWindowSeconds: 301 },
            { minimumRate: 9 },
            { minimumRate: defaults.initialRate + 1 },
            { discoveryMinimumPercent: 50 },
            { recoveryMinimumPercent: 90 },
            { recentHalfLifeMs: 300000 }
        ])
            expect(() => validateTuning(value, defaults)).toThrow();
    });
    it('changes the actual discovery decision without editing code or resetting learning', () => {
        const model = {
            ...initialModel(30, 10),
            tuning: { ...defaults, enabled: true, discoveryMaximumPercent: 10, discoveryBoostPercent: 10 },
            equilibrium: {
                ...initialEquilibrium(30),
                baselineMs: 8000,
                recentMs: 8000,
                healthySince: 1000,
                lastSampleWindow: 20
            }
        };
        const next = paceEquilibrium(model, {
            now: 100000,
            window: 50,
            windowMs: 2000,
            sent: 180,
            ok: 60,
            demand: 100,
            waiting: 100,
            bins: {},
            currentRps: 30,
            pending: 240,
            agedPending: 0
        });
        expect(next.rate).toBeCloseTo(33);
        expect(next.equilibrium!.baselineMs).toBe(8000);
    });
});
