const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { dist } = require('./simulator.cjs');
const policy = require(path.join(dist, 'src/features/dispatch/equilibrium-policy.js'));
let count = 0;
for (const name of fs.readdirSync(process.argv[2]).filter(n => /^policy-\d+\.jsonl$/.test(n))) {
    for (const line of fs.readFileSync(path.join(process.argv[2], name), 'utf8').trim().split('\n').filter(Boolean)) {
        const record = JSON.parse(line);
        assert.deepEqual(JSON.parse(JSON.stringify(policy[record.name](...record.args))), record.result);
        count++;
    }
}
assert.ok(count > 0, 'No policy observations found');
console.log(JSON.stringify({ replayedDecisions: count, mismatches: 0 }));
