"""Launch existing full-stack fixtures; separate settings and UUID namespaces."""
import json, os, subprocess, sys
from pathlib import Path
root = Path('/home/azureuser/hbf/obf-experiments/explorer-20261212')
repo = Path('/home/azureuser/hbf/open-bot-framework')
reference = root.parent / 'discovery60-20261212'
label, settings = sys.argv[1], json.loads(Path(sys.argv[2]).read_text())
run = root / label
run.mkdir(exist_ok=False)
(run / 'candidate').symlink_to(reference / 'candidate', target_is_directory=True)
(run / 'saved-settings.json').write_text(json.dumps({'overrides': settings}, indent=2))
for script in ['run-mixed.cjs', 'run-boundary.cjs']:
    (run / script).write_bytes((reference / script).read_bytes())
env = dict(os.environ, OBF_TEST_REDIS_URI='redis://127.0.0.1:16421', OBF_TEST_KAFKA_BROKERS='127.0.0.1:19092', OBF_EXPLORER_DIST=str(reference / 'candidate/dist'), OBF_EXPLORER_RECORD=str(run), NODE_OPTIONS=f'--require={repo}/load-tests/explorer/record-policy.cjs')
pids = {}
for name in ['mixed', 'boundary']:
    with (run / f'{name}.log').open('w') as log:
        child = subprocess.Popen(['/home/azureuser/.nvm/versions/node/v24.24.0/bin/node', str(run / f'run-{name}.cjs')], cwd=run, env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    pids[name] = child.pid
(run / 'pids.json').write_text(json.dumps(pids))
print(json.dumps(pids))
