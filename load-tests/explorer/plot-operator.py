import json, sys
from pathlib import Path
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
root = Path(sys.argv[1])
fig, axes = plt.subplots(3, 2, figsize=(14, 11), layout='constrained')
fig.suptitle('Operator policy: overload, then falling demand — virtual-time tests', fontsize=17)
colors = {'equilibrium': '#d58a21', 'operator': '#087f8c'}
names = {'equilibrium': 'Existing policy', 'operator': 'Operator policy'}
for row, kind in enumerate(['502', 'silent', 'mixed']):
    for strategy in ['equilibrium', 'operator']:
        r = json.loads((root / f'{kind}-101-{strategy}.json').read_text())
        history = [h for h in r['history'] if h['now'] <= 600000]
        axes[row, 0].plot([h['now']/1000 for h in history], [h['rate'] for h in history], color=colors[strategy], label=names[strategy])
        axes[row, 1].plot([h['now']/1000 for h in history], [h['queue'] for h in history], color=colors[strategy], label=names[strategy])
    axes[row, 0].step([0, 60, 240, 600], [20, 50, 30, 30], where='post', linestyle='--', color='#4b5563', label='Incoming demand')
    axes[row, 0].axhline(38, linestyle=':', color='#bb3333', label='Hidden capacity (evaluation only)')
    label = {'502':'Immediate 502 failures', 'silent':'Missing actual replies', 'mixed':'502 / reset / missing replies'}[kind]
    axes[row, 0].set(title=label, ylabel='Allowed messages / second')
    axes[row, 1].set(title=f'{label}: waiting requests', ylabel='Queued requests')
    for ax in axes[row]:
        ax.axvspan(60, 240, color='#dc2626', alpha=.08)
        ax.axvline(240, color='#555555', linestyle=':', linewidth=1)
        ax.set(xlabel='Elapsed seconds', xlim=(0,600)); ax.grid(alpha=.2)
        ax.spines[['top','right']].set_visible(False)
axes[0, 0].legend(fontsize=8, loc='upper right')
axes[0, 1].legend(fontsize=9)
fig.savefig(root.parent / 'comparison.png', dpi=140)
