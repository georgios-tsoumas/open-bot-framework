import { initialOperator, operate, operatorEmergency } from './operator-policy';
import { initialModel } from './adaptive-policy';
// Independent experimental implementation; do not generate the reference from the production port.
const reference = require('../../../load-tests/explorer/operator-policy.cjs');

it('matches every state of the experimental operator across seeded demand and distress traces', () => {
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
            actual = operate(actual, observation, operatorEmergency);
            expected = reference.operate(expected, observation, operatorEmergency);
            expect(actual).toEqual(expected);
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
