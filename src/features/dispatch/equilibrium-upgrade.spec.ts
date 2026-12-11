import { initialModel } from './adaptive-policy';
import { upgradeEquilibrium, initialEquilibrium } from './equilibrium-policy';

describe('default equilibrium model upgrade', () => {
    it('preserves counters, allowance and a weighted achieved reference, not a peak', () => {
        const old = {
            ...initialModel(10, 10),
            successes: 123,
            failures: 8,
            baselineMs: 8000,
            lastWindow: 44,
            cells: {
                a: {
                    observations: 4,
                    messages: 80,
                    qualifiedMessages: 80,
                    recommendedRate: 90,
                    healthyRate: 20,
                    achievedRate: 18,
                    failureFraction: 0,
                    replyMs: 8000
                },
                b: {
                    observations: 2,
                    messages: 40,
                    qualifiedMessages: 40,
                    recommendedRate: 80,
                    healthyRate: 24,
                    achievedRate: 24,
                    failureFraction: 0,
                    replyMs: 9000
                },
                bad: {
                    observations: 9,
                    messages: 200,
                    qualifiedMessages: 200,
                    recommendedRate: 70,
                    achievedRate: 99,
                    failureFraction: 0.5,
                    replyMs: 500
                }
            }
        };
        const next = upgradeEquilibrium(old);
        expect(next.equilibrium).toMatchObject({
            healthyRate: 20,
            capacityRate: 10,
            baselineMs: 8000,
            mode: 'recover',
            healthySince: 0,
            lastSampleWindow: 44
        });
        expect(next.successes).toBe(123);
        expect(next.failures).toBe(8);
        expect(next.cells).toEqual(old.cells);
        expect(next.rate).toBe(10);
        expect(upgradeEquilibrium(next)).toBe(next);
        expect(old).not.toHaveProperty('equilibrium');
    });
    it('does not invent healthy capacity from a configured rate or unqualified cells', () => {
        const old = initialModel(100, 10);
        expect(upgradeEquilibrium(old).equilibrium!.healthyRate).toBe(0);
        expect(upgradeEquilibrium(old).equilibrium!.capacityRate).toBe(100);
    });
    it('preserves existing experimental models, including outage and optional older fields', () => {
        const state = { ...initialEquilibrium(10), mode: 'outage' as const };
        delete state.lastGrowthWindow;
        const old = { ...initialModel(10, 10), equilibrium: state };
        expect(upgradeEquilibrium(old)).toBe(old);
    });
});
