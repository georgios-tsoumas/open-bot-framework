import { initialOperator, operate, operatorEmergency } from './operator-policy';
import { initialModel } from './adaptive-policy';
// Independent experimental implementation; do not generate the reference from the production port.
const reference = require('../../../load-tests/explorer/operator-policy.cjs');

it('matches the 2.2.0 reference for every seeded transition before expiry', () => {
    for (const seed of [101, 211, 991]) {
        let value = seed;
        const random = () => (value = (Math.imul(value, 1664525) + 1013904223) >>> 0) / 4294967296;
        let actual = initialOperator(),
            expected = reference.initialOperator();
        for (let second = 0; second < 1800; second++) {
            const observation = {
                now: second * 1000,
                demand: second % 300 < 180 ? 50 : 30,
                waiting: second % 300 < 240 ? 100 : 0,
                httpErrors: random() < 0.06 ? 2 : 0,
                missingTimeouts: random() < 0.015 ? 1 : 0,
                confirmedSafeRate: second > 30 ? 36 : 0,
                postCutReplies: random() > 0.2 ? 1 : 0
            };
            actual = operate(actual, observation, operatorEmergency, 10, 1800000);
            expected = reference.operate(expected, observation, operatorEmergency);
            const comparable = { ...actual };
            delete comparable.protectionSince;
            expect(comparable).toEqual(expected);
        }
    }
});

it('honors an explicitly higher deployment floor without changing the default rule', () => {
    const state = operate(
        initialOperator(25),
        { now: 0, demand: 50, waiting: 10, httpErrors: 0, missingTimeouts: 1, confirmedSafeRate: 0, postCutReplies: 0 },
        operatorEmergency,
        20
    );
    expect(state.rate).toBe(20);
    expect(initialModel(10).rate).toBe(10);
});

describe('temporary operator protection', () => {
    const observation = {
        now: 0,
        demand: 80,
        waiting: 10,
        httpErrors: 0,
        missingTimeouts: 0,
        confirmedSafeRate: 40,
        postCutReplies: 1
    };
    const cut = () => operate(initialOperator(40), { ...observation, missingTimeouts: 1 }, operatorEmergency);
    const tick = (s: ReturnType<typeof cut>, now: number, overrides = {}) =>
        operate(s, { ...observation, now, ...overrides }, operatorEmergency);

    it('releases both limits at two minutes and probes past the old peak without jumping', () => {
        let s = tick(cut(), 10000);
        for (let t = 12000; t < 120000; t += 2000) s = tick(s, t);
        expect(s).toMatchObject({ rate: 38, emergencyCeiling: 40, redZone: 40 });
        s = tick(s, 120000);
        expect(s).toMatchObject({ rate: 40, emergencyCeiling: null, redZone: null, mode: 'probe' });
        expect(tick(s, 122000).rate).toBe(42);
    });

    it('never promotes an unresolved emergency on time alone', () => {
        const s = tick(cut(), 150000, { postCutReplies: 0 });
        expect(s).toMatchObject({ mode: 'emergency', rate: 30, redZone: 40 });
        expect(tick(s, 151000)).toMatchObject({ mode: 'probe', rate: 30, redZone: null });
    });

    it('restarts protection on further emergency and transport cuts, not an isolated hold', () => {
        let s = tick(cut(), 5000, { missingTimeouts: 1 });
        expect(s).toMatchObject({ protectionSince: 5000, rate: 20 });
        s = tick(s, 15000);
        s = tick(s, 16000, { httpErrors: 1 });
        expect(s.protectionSince).toBe(5000);
        s = tick(s, 21000, { httpErrors: 1 });
        expect(s).toMatchObject({ protectionSince: 21000, rate: 18 });
        s = tick(s, 26000);
        expect(tick(s, 140999).redZone).toBe(40);
        expect(tick(s, 141000).redZone).toBeNull();
    });

    it('keeps the protection clock at the floor and preserves the post-cut evidence check', () => {
        const first = operate(initialOperator(20), { ...observation, missingTimeouts: 1 }, operatorEmergency);
        const again = tick(first, 5000, { missingTimeouts: 1 });
        expect(again).toMatchObject({ rate: 10, protectionSince: 0, emergencyCutAt: 5000 });
        expect(tick(again, 120000, { postCutReplies: 0 }).mode).toBe('emergency');
    });
});
