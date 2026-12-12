/* Real loopback API/WebSocket/Kafka/Redis/worker validation of the literal operator. */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { scenario } = require('./adaptive-delivery.cjs');
const { profile, plan } = require('../explorer/operator-workload.cjs');
async function main() {
    const [kind, destination] = process.argv.slice(2);
    assert(['502','silent','mixed','healthy','500'].includes(kind));
    assert(destination, 'Output directory required');
    const output=path.resolve(destination); fs.mkdirSync(output,{recursive:false});
    const workload=profile(kind==='healthy'?'mixed':kind,kind==='healthy'?80:38);
    const options={ operator:true, freshDemand:true, operatorWorkload:workload,
        arrivalPlan:plan(workload).map((v,n)=>({seconds:v.at/1000,flow:v.flow,trace:`operator-${n}`})),
        kind:'healthy-jitter', adaptive:true, ackMs:3, replyMs:11000, capacity:workload.phases[0].capacity,
        workers:12,workerReplicas:2,partitions:32,windowMs:2000,initialRate:20,
        replyTimeoutMs:30000,clientReplyWaitMs:31000,dispatchTimeoutMs:60000,seconds:600 };
    fs.writeFileSync(path.join(output,'manifest.json'),JSON.stringify(options,null,2));
    const result=await scenario(`operator-${kind}`,options,output);
    fs.writeFileSync(path.join(output,'summary.json'),JSON.stringify(result,null,2));
}
if(require.main===module) main().catch(e=>{console.error(e);process.exitCode=1;});
