const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { scenario } = require('./adaptive-delivery.cjs');
const { arrivalPlan, durationSeconds } = require('./fresh-demand-profile.cjs');
async function main() {
    assert(process.argv[2], 'Provide an output directory outside the checkout');
    const output = path.resolve(process.argv[2]);
    fs.mkdirSync(output, { recursive: true });
    const options = {
        freshDemand: true,
        kind: 'healthy-jitter',
        adaptive: true,
        equilibrium: true,
        ackMs: 3,
        replyMs: 11000,
        capacity: 100000,
        workers: 12,
        workerReplicas: 2,
        partitions: 32,
        windowMs: 2000,
        initialRate: 10,
        replyTimeoutMs: 30000,
        clientReplyWaitMs: 31000,
        dispatchTimeoutMs: 60000,
        seconds: durationSeconds
    };
    fs.writeFileSync(path.join(output, 'case.json'), JSON.stringify(options, null, 2));
    fs.writeFileSync(path.join(output, 'arrival-plan.json'), JSON.stringify(arrivalPlan()));
    const result = await scenario('fresh-demand', options, output);
    fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(result, null, 2));
}
if (require.main === module)
    main().catch(error => {
        console.error(error);
        process.exitCode = 1;
    });
