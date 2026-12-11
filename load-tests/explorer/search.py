"""Bounded, reproducible offline TPE search. Never writes live bot settings."""
import argparse, json, os, subprocess, time
from pathlib import Path
import optuna

parser = argparse.ArgumentParser()
parser.add_argument('--output', required=True)
parser.add_argument('--trials', type=int, default=32)
args = parser.parse_args()
out = Path(args.output); out.mkdir(parents=True, exist_ok=True)
worker = subprocess.Popen([os.environ.get('NODE', 'node'), str(Path(__file__).with_name('simulator.cjs'))], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def evaluate(overrides, seeds):
    worker.stdin.write(json.dumps({'overrides': overrides, 'seeds': seeds}) + '\n'); worker.stdin.flush()
    row = json.loads(worker.stdout.readline())
    if 'error' in row: raise RuntimeError(row['error'])
    return row

spaces = {
    'discoveryLatencyMultiplier': [0.5, 1.0, 2.0],
    'discoveryBoostPercent': [25, 40, 60, 80],
    'latencyTolerancePercent': [5, 10, 20, 35],
    'baselineHalfLifeMs': [60000, 120000, 240000],
    'backoffPercent': [10, 20, 35],
    'boundaryRetentionMs': [15000, 30000, 60000],
    'recoveryMaximumPercent': [40, 60, 80],
}
baseline = {'discoveryLatencyMultiplier': 2.0, 'discoveryBoostPercent': 60, 'latencyTolerancePercent': 5, 'baselineHalfLifeMs': 120000, 'backoffPercent': 20, 'boundaryRetentionMs': 60000, 'recoveryMaximumPercent': 40}
train_seeds, validation_seeds = [101, 103], [211, 223, 227]
manifest = {'optimizer': 'Optuna TPE', 'version': optuna.__version__, 'seed': 20261212, 'trials': args.trials, 'spaces': spaces, 'trainSeeds': train_seeds, 'validationSeeds': validation_seeds, 'fixed': {'initialRate': 20, 'discoveryMinimumMs': 2000, 'minimumRate': 10}, 'score': 'mean(100*phaseFailureFraction + 25*rejectionFraction + p95ms/10000 + 0.1*rateVariationPerSecond) + 0.2*worstScenarioScore', 'limitations': 'Transport scheduling is simulated. Full-stack validation required. No runtime policy changes.'}
(out / 'manifest.json').write_text(json.dumps(manifest, indent=2))
started = time.perf_counter()
def objective(trial):
    values = {k: trial.suggest_categorical(k, v) for k, v in spaces.items()}
    result = evaluate(values, train_seeds)
    constraints = [max(10-r['minRate'] for r in result['results']), max(r['unresolved'] for r in result['results']), max(r['rejectionFraction'] - 0.25 for r in result['results'] if r['scenario'] != 'mixed')]
    trial.set_user_attr('constraints', constraints)
    (out / f'trial-{trial.number:03d}.json').write_text(json.dumps({'overrides': values, **result}, indent=2))
    return result['score']
study = optuna.create_study(direction='minimize', sampler=optuna.samplers.TPESampler(seed=20261212, n_startup_trials=10, constraints_func=lambda t: t.user_attrs['constraints']), storage=f'sqlite:///{out / "study.sqlite"}', study_name='controller-explorer')
study.enqueue_trial(baseline)
study.enqueue_trial({**baseline, 'discoveryLatencyMultiplier': 0.5})
try:
    study.optimize(objective, n_trials=args.trials)
    candidates, seen = [], set()
    for trial in sorted([t for t in study.trials if t.value is not None and max(t.user_attrs['constraints']) <= 0], key=lambda t: t.value):
        key = json.dumps(trial.params, sort_keys=True)
        if key in seen: continue
        seen.add(key); candidates.append(trial)
        if len(candidates) == 3: break
    validation = [{'label': 'baseline', 'overrides': baseline, **evaluate(baseline, validation_seeds)}]
    for trial in candidates:
        validation.append({'label': f'trial-{trial.number}', 'overrides': trial.params, **evaluate(trial.params, validation_seeds)})
    # Scenario holdouts: unseen capacities and longer load periods, not only new RNG seeds.
    stress = []
    for candidate in validation:
        runs = []
        for scenario, capacity, duration in [('slow-capacity', 28, 360000), ('boundary', 48, 300000)]:
            worker.stdin.write(json.dumps({'overrides': candidate['overrides'], 'scenario': scenario, 'seed': 991, 'capacity': capacity, 'durationMs': duration}) + '\n'); worker.stdin.flush()
            row = json.loads(worker.stdout.readline())
            if 'error' in row: raise RuntimeError(row['error'])
            runs.append(row)
        stress.append({'label': candidate['label'], 'results': runs})
    report = {'elapsedSeconds': time.perf_counter()-started, 'validation': validation, 'scenarioHoldouts': stress, 'bestTrainingTrial': study.best_trial.number}
    (out / 'results.json').write_text(json.dumps(report, indent=2))
    print(json.dumps({'elapsedSeconds': report['elapsedSeconds'], 'candidates': [{'label': r['label'], 'score': r['score'], 'overrides': r['overrides']} for r in validation]}), flush=True)
finally:
    worker.stdin.close(); worker.wait(timeout=10)
