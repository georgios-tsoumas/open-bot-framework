/* Assess completed artifacts, including outcomes arriving after traffic stops. */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const directory = path.resolve(process.argv[2]);
const result = JSON.parse(fs.readFileSync(path.join(directory, 'summary.json')));
const trace = JSON.parse(fs.readFileSync(path.join(directory, `${result.name}-trace.json`)));
const phases = [['warmup', 0, 60], ['overload', 60, 240], ['lower-demand', 240, 540], ['final-minute', 540, 600]];
const assessment = {
    offered: result.offeredRequests,
    successful: result.successfulReplies,
    httpFailures: result.httpErrors,
    missing: result.missingReplies,
    clientErrors: result.clientErrors,
    finalRate: result.finalModels[0].rate,
    minimumRate: Math.min(...trace.snapshots.filter(s => s.models?.length).map(s => s.models[0].rate)),
    phases: phases.map(([name, start, end]) => {
        const requests = trace.exchanges.filter(x => {
            const at = (x.scheduledAt - result.startedAtMs) / 1000;
            return at >= start && at < end;
        });
        return { name, offered: requests.length, successful: requests.filter(x => x.replyAt).length,
            failed: requests.filter(x => !x.replyAt).length };
    })
};
fs.writeFileSync(path.join(directory, 'release-assessment.json'), JSON.stringify(assessment, null, 2));
console.log(JSON.stringify(assessment, null, 2));
assert.equal(trace.exchanges.length, result.offeredRequests, 'Every offered request needs a terminal observation');
assert.equal(result.successfulReplies + result.httpErrors + result.missingReplies + result.clientErrors, result.offeredRequests);
assert.equal(result.prematureAcks, 0, 'Direct Line must wait for the bot HTTP acknowledgement');
assert.equal(result.callbackErrors, 0, 'The fixture callback path must work');
assert.equal(result.clientErrors, 0, 'Generator/network errors invalidate this test');
assert(assessment.minimumRate >= 10);
assert.equal(assessment.phases.at(-1).offered, 1800);
assert.equal(assessment.phases.at(-1).failed, 0, 'Feasible final phase must recover');
if (result.name === 'operator-healthy') assert.equal(assessment.successful, assessment.offered);
console.log('Release assessment passed; overloaded-phase failures remain reported, not automatically failed.');
