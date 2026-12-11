/* Run each case against two separately built revisions with OBF_TEST_DIST.
 * Explicit localhost Redis/Kafka are mandatory. Never use production endpoints. */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { scenario } = require('./adaptive-delivery.cjs');
const cases = {
    'low-demand': {
        users: 400,
        replyMs: 20000,
        loadPhases: [
            { startSeconds: 0, endSeconds: 90, users: 400 },
            { startSeconds: 90, endSeconds: 450, users: 1, messageIntervalMs: 60000 },
            { startSeconds: 450, endSeconds: 540, users: 400 }
        ],
        seconds: 540
    },
    'mean-drift': { meanDrift: true, seconds: 240 },
    'lose-two': { fleetLoss: 2, seconds: 260 },
    'lose-three': { fleetLoss: 3, seconds: 260 },
    'upstream-silent': {
        replyDelays: [8000, 8000, 8000, 8000, 200],
        fault: { kind: 'silent', start: 40, end: 90, percent: 100 },
        seconds: 240
    },
    'upstream-502': {
        replyDelays: [8000, 8000, 8000, 8000, 200],
        fault: { kind: '502', start: 40, end: 80 },
        seconds: 220
    },
    'permanent-silent': { users: 400, fault: { kind: 'silent', start: 0, end: 1000, percent: 100 }, seconds: 90 },
    'partial-bursts': {
        replyMs: 200,
        fault: { kind: 'silent', start: 40, end: 100, percent: 50 },
        seconds: 220
    },
    'fast-to-llm': { replyDelaysStart: 20, replyDelays: [5000, 10000, 15000, 20000], replyMs: 50, seconds: 200 }
};
async function main() {
    const [variant, name, directory] = process.argv.slice(2);
    assert(['baseline', 'candidate'].includes(variant), 'Specify baseline or candidate');
    assert(cases[name], `Case must be one of ${Object.keys(cases).join(', ')}`);
    assert(directory, 'Specify an output directory outside the repository');
    const output = path.resolve(directory, variant, name);
    fs.mkdirSync(output, { recursive: true });
    const options = {
        kind: 'healthy-jitter',
        adaptive: true,
        equilibrium: variant === 'candidate',
        ackMs: 3,
        replyMs: 8000,
        capacity: 100000,
        users: 240,
        workers: 12,
        workerReplicas: 2,
        partitions: 32,
        windowMs: 2000,
        initialRate: 18,
        replyTimeoutMs: 30000,
        clientReplyWaitMs: 31000,
        dispatchTimeoutMs: 60000,
        failedPostPauseMs: 1000,
        ...cases[name]
    };
    fs.writeFileSync(path.join(output, 'case.json'), JSON.stringify(options, null, 2));
    const result = await scenario(name, options, output);
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(result, null, 2));
}
if (require.main === module)
    main().catch(error => {
        console.error(error);
        process.exitCode = 1;
    });
module.exports = { cases };
