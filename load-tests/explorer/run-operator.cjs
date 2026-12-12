const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { simulate } = require('./simulator.cjs');
const { profile } = require('./operator-workload.cjs');
const output = process.argv[2];
assert(output, 'Pass a new output directory');
fs.mkdirSync(output, { recursive: false });
const emergency = { cutIntervalMs: 5000, stableMs: 10000, requirePostCutReplies: true };
const manifest = { method: 'User operator policy; no optimization', emergency,
    initialRate: 20, minimumRate: 10, initialAcceleration: 2, probeStep: 2, probeIntervalMs: 2000,
    firstRampHoldMs: 5000, secondRampHoldMs: 10000, nearBoundaryHoldMs: 5000,
    retreatStep: 2, queueMargin: 5, deadlineMs: 60000, replyDeadlineMs: 30000,
    retryMaxAttempts: 4, demand: 'unique arrivals in last second; retries excluded',
    safeEvidence: 'Fully completed healthy 2-second batch; credit min(applied allowance, achieved sends/s)',
    emergencyBoundaryLifetime: 'Retained for this run; no unapproved expiry or capacity-scale reset',
    seeds: [101, 211, 991], evaluation: 'Overload is not automatically a controller failure. Compare completed delivery and avoidable failure against capacity-aware reference; then separately evaluate feasible tail.' };
fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2));
const results = [];
const started = performance.now();
for (const kind of ['502', 'silent', 'mixed', 'healthy']) {
    const workload = profile(kind === 'healthy' ? '502' : kind, kind === 'healthy' ? 80 : 38);
    fs.writeFileSync(path.join(output, `${kind}-workload.json`), JSON.stringify(workload, null, 2));
    for (const seed of manifest.seeds) for (const strategy of ['equilibrium', 'operator', 'reference']) {
        const r = simulate({ strategy, scenario: `operator-${kind}`, workload, seed, emergency,
            referenceRate: strategy === 'reference' ? workload.phases[0].capacity : null, trace: true });
        assert.equal(r.unresolved, 0); assert(r.minRate >= 10);
        fs.writeFileSync(path.join(output, `${kind}-${seed}-${strategy}.json`), JSON.stringify(r));
        const { history, records, ...summary } = r;
        results.push({ kind, ...summary });
        console.log(JSON.stringify({ kind, seed, strategy, successful: r.successes, failed: r.failed, missing: r.missing,
            finalRate: r.finalRate, phases: r.phases.map(p => ({ name: p.name, requests: p.requests, failed: p.failed, missing: p.missing, actualReplyRps: p.actualReplyRps, queueP95Ms: p.queueP95Ms })) }));
    }
}
fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify({ elapsedSeconds: (performance.now()-started)/1000, results }, null, 2));
