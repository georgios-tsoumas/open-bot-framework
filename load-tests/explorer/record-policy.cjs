/* Test-only preload. Record pure-policy inputs/outputs from isolated workers. */
const fs = require('node:fs');
const path = require('node:path');
if (process.env.OBF_EXPLORER_RECORD && process.env.OBF_EXPLORER_DIST) {
    const policy = require(path.join(process.env.OBF_EXPLORER_DIST, 'src/features/dispatch/equilibrium-policy.js'));
    for (const name of ['learnEquilibrium', 'paceEquilibrium']) {
        const original = policy[name];
        policy[name] = (...args) => {
            const result = original(...args);
            fs.appendFileSync(path.join(process.env.OBF_EXPLORER_RECORD, `policy-${process.pid}.jsonl`), JSON.stringify({ name, args, result }) + '\n');
            return result;
        };
    }
}
