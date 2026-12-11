import json, sys
from pathlib import Path
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
root = Path(sys.argv[1])
trials = [json.loads(p.read_text()) for p in sorted((root / 'search-v2').glob('trial-*.json'))]
fig, axes = plt.subplots(2, 2, figsize=(13, 8), layout='constrained')
fig.suptitle('OBF offline explorer — measured validation', fontsize=17)
scores = [r['score'] for r in trials]
axes[0, 0].plot(scores, '.', color='#6b7280', label='Each trial')
axes[0, 0].plot([min(scores[:i+1]) for i in range(len(scores))], color='#4f46e5', label='Best so far')
axes[0, 0].set(title='Training objective (lower is better)', xlabel='Trial', ylabel='Weighted loss')
axes[0, 0].legend()
colors = {'baseline': '#e89b25', 'tuned': '#0d9488'}
for label in ['baseline', 'tuned']:
    folder = root / label / 'mixed'
    summary = json.loads((folder / 'summary.json').read_text())
    trace = json.loads(next(folder.glob('*-trace.json')).read_text())
    start = summary['startedAtMs']
    samples = [s for s in trace['snapshots'] if s.get('models') and s['seconds'] <= 600]
    axes[0, 1].plot([s['seconds'] for s in samples], [s['models'][0]['rate'] for s in samples], color=colors[label], label=label)
    counts = [0]*60
    for r in trace['exchanges']:
        if 'replyAt' in r:
            i = int((r['replyAt']-start)/10000)
            if 0 <= i < 60: counts[i] += 1
    axes[1, 0].plot([i*10+5 for i in range(60)], [n/10 for n in counts], color=colors[label], label=label)
for ax in [axes[0, 1], axes[1, 0]]:
    ax.axvspan(300, 420, alpha=.12, color='red', label='Injected total outage')
    ax.axvline(420, linestyle=':', color='#555555'); ax.legend(fontsize=8); ax.set(xlabel='Elapsed seconds', ylabel='Messages / second')
axes[0, 1].set_title('Real full-stack allowance')
axes[1, 0].set_title('Real full-stack completed replies (10-second bins)')
rows = json.loads((root / 'full-stack-comparison.json').read_text())
mixed = [r for r in rows if r['case'] == 'mixed']
axes[1, 1].bar([r['label'] for r in mixed], [r['recoveryFailedPosts'] for r in mixed], color=list(colors.values()))
axes[1, 1].set(title='Failed POSTs in healthy recovery', ylabel='Requests out of 9,000')
for i, r in enumerate(mixed): axes[1, 1].text(i, r['recoveryFailedPosts']+40, str(r['recoveryFailedPosts']), ha='center')
for ax in axes.flat: ax.grid(axis='y', alpha=.2); ax.spines[['top', 'right']].set_visible(False)
fig.savefig(root / 'comparison.png', dpi=150)
