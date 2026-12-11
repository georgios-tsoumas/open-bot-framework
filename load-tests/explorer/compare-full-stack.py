"""Summarize measured full-stack outcomes, never substitute simulator scores."""
import argparse, json
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument('baseline'); parser.add_argument('candidate'); parser.add_argument('output')
args = parser.parse_args()
def percentile(a, q):
    a = sorted(a)
    return a[min(len(a)-1, int(len(a)*q))] if a else None
report = []
for label, folder in [('baseline', args.baseline), ('candidate', args.candidate)]:
    for case in ['mixed', 'bounded-bot']:
        root = Path(folder) / case
        summary = json.loads((root / 'summary.json').read_text())
        trace = json.loads(next(root.glob('*-trace.json')).read_text())
        start = summary['startedAtMs']
        snapshots = [s for s in trace['snapshots'] if s.get('models')]
        exchanges = trace['exchanges']
        row = dict(label=label, case=case, offered=len(exchanges), successes=summary['successfulReplies'], failedPosts=summary['httpErrors'], missing=summary['missingReplies'], rejectedAttempts=summary['rejectedAttempts'], botAttempts=summary['received'], callbackErrors=summary['callbackErrors'], prematureAcks=summary['prematureAcks'], minRate=min(s['models'][0]['rate'] for s in snapshots), maxRate=max(s['models'][0]['rate'] for s in snapshots), finalMode=summary['finalModels'][0]['equilibrium']['mode'])
        if case == 'mixed':
            requests = [r for r in exchanges if 420000 <= r['offeredAt']-start < 600000]
            samples = [s for s in snapshots if 420 <= s['seconds'] < 600]
            normal = [s for s in samples if s['models'][0]['equilibrium']['mode'] == 'normal']
            def gate(s):
                m = s['models'][0]; eq = m['equilibrium']
                return eq['recentMs'] > eq['baselineMs'] * (1+m['tuning']['latencyTolerancePercent']/100)
            row.update(recoveryOffered=len(requests), recoveryFailedPosts=sum(r.get('status') != 200 for r in requests), recoveryMissing=sum(bool(r.get('missingReply')) for r in requests), recoveryP95Ms=percentile([r['replyAt']-r['begin'] for r in requests if 'replyAt' in r], .95), recoveryEndAllowance=samples[-1]['models'][0]['rate'], recoveryLastMinuteRps=sum(540000 <= r.get('replyAt', 0)-start < 600000 for r in exchanges)/60, normalRecoverySnapshots=len(normal), latencyGateClosedSnapshots=sum(gate(s) for s in normal), maxGeneratorDelayMs=max(r['offeredAt']-r['scheduledAt'] for r in exchanges))
        report.append(row)
Path(args.output).write_text(json.dumps(report, indent=2))
for row in report: print(json.dumps(row))
