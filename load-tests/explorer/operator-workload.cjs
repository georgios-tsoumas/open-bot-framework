/* Hidden bot capacity belongs only to the fixture and evaluator. The controller
 * receives arrivals, queue size and outcomes, never capacity or the future plan. */
const { createHash } = require('node:crypto');
function profile(fault = '502', capacity = 38) {
    return { durationMs: 600000, fault, phases: [
        { name: 'warmup', start: 0, end: 60000, rate: 20, capacity },
        { name: 'overload', start: 60000, end: 240000, rate: 50, capacity },
        { name: 'falling-demand', start: 240000, end: 540000, rate: 30, capacity },
        { name: 'feasible-tail', start: 540000, end: 600000, rate: 30, capacity }
    ] };
}
function plan(workload) {
    return workload.phases.flatMap(p => Array.from({ length: Math.floor((p.end-p.start)*p.rate/1000) }, (_, n) => ({ at: p.start+n*1000/p.rate, flow: 'slow' })));
}
function behavior(workload, request, now, recentArrivals, seed) {
    const phase = workload.phases.find(p => now >= p.start && now < p.end) || workload.phases.at(-1);
    const hash = createHash('sha256').update(`operator-v1:${seed}:${request.id}`).digest();
    const replyMs = 5000 + hash.readUInt32BE(0) % 15001;
    let fault = null;
    if (recentArrivals > phase.capacity) {
        fault = workload.fault === 'mixed' ? ['502', 'reset', 'silent'][hash[4] % 3] : workload.fault;
    }
    return { replyMs, fault };
}
module.exports = { profile, plan, behavior };
