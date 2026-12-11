import { AdaptiveModel, initialModel, ReplyObservation } from './adaptive-policy';
import { initialEquilibrium, learnEquilibrium, paceEquilibrium } from './equilibrium-policy';
import { tuningDefaults } from './adaptive-tuning';

const frozen = jest.requireActual<{
    learnEquilibrium: typeof learnEquilibrium;
    paceEquilibrium: typeof paceEquilibrium;
}>('./fixtures/equilibrium-0eefe5d.cjs');
const canonical = (model: AdaptiveModel): unknown =>
    JSON.parse(
        JSON.stringify({ ...model, tuning: undefined, settingsRevision: undefined }, (_, value: unknown) =>
            typeof value === 'number' ? Number(value.toPrecision(11)) : value
        )
    );
it('preserves pre-settings decisions through slow replies, demand, loss, outage and recovery at defaults', () => {
    let before: AdaptiveModel = { ...initialModel(30, 10), equilibrium: initialEquilibrium(30) };
    let after: AdaptiveModel = { ...before, tuning: { ...tuningDefaults(), enabled: true } };
    for (let window = 1; window <= 250; window++) {
        const quiet = window > 100 && window < 140;
        const sent = quiet ? 1 : Math.max(8, Math.floor(before.rate * 2));
        const failed = window >= 50 && window <= 65 ? sent : window === 180 ? Math.ceil(sent / 5) : 0;
        const ms = window % 17 === 0 ? 200 : window > 140 ? 12000 : 8000;
        const cohort: ReplyObservation = {
            window,
            observedWindow: window + 10,
            windowMs: 2000,
            sent,
            ok: sent - failed,
            failed,
            skipped: 0,
            latencySum: ms * (sent - failed),
            allowanceSum: sent * before.rate,
            demand: quiet ? 0 : 100
        };
        before = frozen.learnEquilibrium(before, cohort);
        after = learnEquilibrium(after, cohort);
        expect(canonical(after)).toEqual(canonical(before));
        const pressure = {
            window: window + 10,
            now: (window + 10) * 2000,
            windowMs: 2000,
            sent: quiet ? 1 : before.rate * 6,
            ok: quiet ? 1 : 100,
            demand: quiet ? 0 : 100,
            waiting: quiet ? 0 : 60,
            pending: 100,
            agedPending: 0,
            bins: {},
            currentRps: before.rate
        };
        before = frozen.paceEquilibrium(before, pressure);
        after = paceEquilibrium(after, pressure);
        expect(canonical(after)).toEqual(canonical(before));
    }
});
