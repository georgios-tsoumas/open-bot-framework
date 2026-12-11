"""Complete distinct-candidate validation for the initial study's duplicate shortlist.
No additional optimization trials or changed objective; reuse existing evaluations.
"""
import json, os, subprocess, sys, time
from pathlib import Path
root = Path(sys.argv[1]); previous = json.loads((root / 'results.json').read_text())
manifest = json.loads((root / 'manifest.json').read_text())
trials = []
for p in root.glob('trial-*.json'):
    row = json.loads(p.read_text()); row['label'] = f'trial-{int(p.stem.split("-")[1])}'
    if any(r['minRate'] < 10 or r['unresolved'] > 0 or (r['scenario'] != 'mixed' and r['rejectionFraction'] > .25) for r in row['results']): continue
    trials.append(row)
shortlist, seen = [], set()
for row in sorted(trials, key=lambda x: x['score']):
    key = json.dumps(row['overrides'], sort_keys=True)
    if key in seen: continue
    shortlist.append(row); seen.add(key)
    if len(shortlist) == 3: break
worker = subprocess.Popen([os.environ.get('NODE', 'node'), str(Path(__file__).with_name('simulator.cjs'))], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def call(payload):
    worker.stdin.write(json.dumps(payload)+'\n'); worker.stdin.flush()
    result = json.loads(worker.stdout.readline())
    if 'error' in result: raise RuntimeError(result['error'])
    return result
start = time.perf_counter()
validation = [previous['validation'][0]]
holdouts = [previous['scenarioHoldouts'][0]]
try:
    for row in shortlist:
        prior = next((p for p in previous['validation'][1:] if p['overrides'] == row['overrides']), None)
        if prior:
            validation.append(prior)
            holdouts.append(next(p for p in previous['scenarioHoldouts'] if p['label'] == prior['label']))
        else:
            validation.append({'label': row['label'], 'overrides': row['overrides'], **call({'overrides': row['overrides'], 'seeds': manifest['validationSeeds']})})
            holdouts.append({'label': row['label'], 'results': [call({'overrides': row['overrides'], 'scenario': scenario, 'seed': 991, 'capacity': capacity, 'durationMs': duration}) for scenario, capacity, duration in [('slow-capacity', 28, 360000), ('boundary', 48, 300000)]]})
    report = {**previous, 'validation': validation, 'scenarioHoldouts': holdouts, 'additionalValidationSeconds': time.perf_counter()-start, 'uniqueTrialConfigurations': len({json.dumps(x['overrides'], sort_keys=True) for x in trials})}
    (root / 'unique-results.json').write_text(json.dumps(report, indent=2))
    print(json.dumps({k:report[k] for k in ['uniqueTrialConfigurations', 'additionalValidationSeconds']}))
    for r in validation: print(json.dumps({'label':r['label'],'score':r['score'],'overrides':r['overrides']}))
finally:
    worker.stdin.close(); worker.wait(timeout=10)
