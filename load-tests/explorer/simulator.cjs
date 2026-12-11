/* Offline only. Executes the shipped controller unchanged against virtual events.
 * Transport/worker scheduling is a model, not a replacement for full-stack tests. */
const path = require('node:path');
const readline = require('node:readline');
const dist = process.env.OBF_EXPLORER_DIST || path.resolve(__dirname, '../../dist');
const { initialModel } = require(path.join(dist, 'src/features/dispatch/adaptive-policy.js'));
const { initialEquilibrium, learnEquilibrium, paceEquilibrium } = require(path.join(dist, 'src/features/dispatch/equilibrium-policy.js'));
const { tuningDefaults, validateTuning } = require(path.join(dist, 'src/features/dispatch/adaptive-tuning.js'));
const { arrivalPlan, botBehavior } = require('../resilience/fresh-demand-profile.cjs');
const saved = { enabled: true, initialRate: 20, discoveryMinimumMs: 2000, discoveryBoostPercent: 60 };

class Events {
    constructor() { this.heap = []; this.sequence = 0; }
    push(at, fn) {
        const x = { at, fn, sequence: this.sequence++ }, a = this.heap;
        a.push(x); let i = a.length - 1;
        while (i) { const p = (i - 1) >> 1; if (!this.before(x, a[p])) break; a[i] = a[p]; i = p; }
        a[i] = x;
    }
    before(a, b) { return a.at < b.at || (a.at === b.at && a.sequence < b.sequence); }
    pop() {
        const a = this.heap, first = a[0], last = a.pop();
        if (a.length) {
            let i = 0;
            while (2 * i + 1 < a.length) {
                let c = 2 * i + 1;
                if (c + 1 < a.length && this.before(a[c + 1], a[c])) c++;
                if (!this.before(a[c], last)) break;
                a[i] = a[c]; i = c;
            }
            a[i] = last;
        }
        return first;
    }
}
function random(seed) {
    let a = seed >>> 0;
    return () => { a += 0x6D2B79F5; let t = a; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
class Evidence {
    constructor(windowMs = 2000, offset = 0) { this.windowMs = windowMs; this.offset = offset; this.cohorts = new Map(); this.signals = new Map(); this.scan = 0; }
    window(now) { return Math.floor((now + this.offset) / this.windowMs); }
    signal(now) { const w = this.window(now); if (!this.signals.has(w)) this.signals.set(w, { sent: 0, ok: 0, demand: 0 }); return this.signals.get(w); }
    admit(now, rate, denied = 0) {
        const window = this.window(now);
        if (!this.cohorts.has(window)) this.cohorts.set(window, { window, windowMs: this.windowMs, sent: 0, done: 0, ok: 0, failed: 0, skipped: 0, latencySum: 0, allowanceSum: 0, demand: 0 });
        const c = this.cohorts.get(window); c.sent++; c.allowanceSum += rate; c.demand += denied;
        const s = this.signal(now); s.sent++; s.demand += denied;
        return { c, started: now, done: false };
    }
    finish(marker, now, outcome) {
        if (marker.done) return false;
        marker.done = true; marker.c.done++; marker.c[outcome]++;
        if (outcome === 'ok') { marker.c.latencySum += now - marker.started; this.signal(now).ok++; }
        return true;
    }
    read(now) {
        const keys = [...this.cohorts.keys()].sort((a, b) => a - b);
        if (!keys.length) return null;
        const first = this.scan % keys.length; this.scan += 64;
        for (const w of keys.slice(first, first + 64)) {
            const c = this.cohorts.get(w);
            if (w < this.window(now) && c.done === c.sent) {
                this.cohorts.delete(w); return { ...c, observedWindow: this.window(now) };
            }
        }
        return null;
    }
    pressure(now, waiting, pending) {
        const window = this.window(now);
        const o = { window, now: now + this.offset, windowMs: this.windowMs, sent: 0, ok: 0, demand: 0, bins: {}, currentRps: 0, waiting, pending, agedPending: 0 };
        for (let d = 1; d <= 3; d++) { const s = this.signals.get(window - d); if (s) for (const k of ['sent', 'ok', 'demand']) o[k] += s[k]; }
        return o;
    }
}
const percentile = (a, q) => a.length ? [...a].sort((a, b) => a - b)[Math.min(a.length - 1, Math.floor(a.length * q))] : 0;

function simulate({ overrides = {}, scenario = 'mixed', seed = 1, trace = false, durationMs, capacity, controllerPhaseMs } = {}) {
    const tuning = { ...tuningDefaults(), ...saved, ...overrides };
    validateTuning(tuning, tuningDefaults());
    const rng = random(seed), events = new Events();
    const offset = controllerPhaseMs ?? Math.floor(rng() * 2000);
    const evidence = new Evidence(2000, offset);
    let model = { ...initialModel(tuning.initialRate, 10), tuning, equilibrium: initialEquilibrium(tuning.initialRate) };
    const duration = durationMs || (scenario === 'mixed' ? 600000 : scenario === 'quiet' ? 480000 : 240000);
    const queue = [], records = [], history = [], arrivals = [], workers = new Set();
    let now = 0, tokens = 1, stamp = 0, wakeAt = Infinity, seq = 0, pending = 0, attempts = 0, rejections = 0, samples = 0;
    let minRate = model.rate, maxRate = model.rate, variance = 0, previousRate = model.rate, gateClosed = 0, normalRecovery = 0;
    const maxWorkers = 24, deadlineMs = 60000;
    function schedule(at, fn) { if (at <= duration + 100000) events.push(Math.max(now, at), fn); }
    function refill() { tokens = Math.min(1, tokens + (now - stamp) * model.rate / 1000); stamp = now; }
    function wake(at) {
        if (at >= wakeAt) return;
        wakeAt = at;
        schedule(at, () => { if (wakeAt !== at) return; wakeAt = Infinity; pump(); });
    }
    function complete(r, status) {
        if (r.completed) return;
        r.completed = now || 0.001; r.status = status;
        workers.delete(r);
        if (r.user !== undefined && now < duration) schedule(now + 20, () => offer({ user: r.user }));
    }
    function offer(item) {
        const r = { id: seq++, ...item, offered: now, attempts: 0, ready: now, queued: true };
        records.push(r); queue.push(r);
        schedule(now + deadlineMs, () => {
            if (!r.acked && !r.completed) { r.queued = false; if (r.marker && evidence.finish(r.marker, now, 'skipped')) pending--; complete(r, 'deadline'); wake(now); }
        });
        pump();
    }
    function bot(r) {
        const seconds = now / 1000;
        if (scenario === 'mixed') return botBehavior({ flow: r.flow, trace: seed === 0 ? r.trace : `${r.trace}:seed-${seed}` }, seconds, true);
        const normalCapacity = capacity || (scenario === 'slow-capacity' ? 40 : 24);
        const limit = seconds >= 60 && seconds < 100 ? Math.round(normalCapacity * 2 / 3) : normalCapacity;
        if (scenario === 'quiet') return { replyMs: 11000, fault: null };
        if (scenario === 'drift') return { replyMs: seconds < 60 ? 8000 : 10000 + rng() * 2000, fault: null };
        if (scenario === 'slow-capacity') return { replyMs: 6000 + rng() * 14000, fault: arrivals.length > limit ? (rng() < 0.5 ? '502' : 'silent') : null };
        return { replyMs: 200 + [0, 40, -20, 30, -10][attempts % 5], fault: arrivals.length > limit ? '502' : null };
    }
    function send(r) {
        r.attempts++; attempts++; r.queued = false;
        r.marker = evidence.admit(now, model.rate, queue.some(q => q.queued) ? 1 : 0); pending++;
        const marker = r.marker;
        const dispatchAt = now;
        arrivals.push(now); while (arrivals.length && arrivals[0] < now - 1000) arrivals.shift();
        const result = bot(r);
        schedule(now + tuning.replyTimeoutMs, () => { if (evidence.finish(marker, now, 'failed')) pending--; });
        if (result.fault === '502') {
            rejections++;
            schedule(now + 3, () => {
                if (evidence.finish(marker, now, 'failed')) pending--;
                if (r.completed) return;
                if (r.attempts >= 4) complete(r, 'http-failed');
                else { const ceiling = Math.min(5000, 500 * 2 ** (r.attempts - 1)); r.ready = now + Math.ceil(ceiling / 2 + rng() * ceiling / 2); r.queued = true; queue.push(r); }
                pump();
            });
        } else {
            schedule(now + 3, () => { r.acked = now; workers.delete(r); pump(); });
            if (result.fault !== 'silent') schedule(now + result.replyMs, () => {
                if (evidence.finish(marker, now, r.attempts > 1 ? 'skipped' : 'ok')) pending--;
                if (!r.completed) { r.replyAt = now; r.dispatchAt = dispatchAt; complete(r, 'ok'); }
            });
            schedule(now + 31003, () => { if (!r.completed) complete(r, 'missing'); });
        }
    }
    function pump() {
        refill();
        // Model the worker slots held while awaiting admission/backoff; ACK releases them.
        for (const r of queue) if (r.queued && !r.completed && !workers.has(r) && workers.size < maxWorkers) workers.add(r);
        let next = Infinity;
        for (const r of queue) {
            if (!r.queued || r.completed || !workers.has(r)) continue;
            // Same pre-dispatch deadline check as the worker, even when an arrival,
            // permit and deadline happen at the same virtual timestamp.
            if (now >= r.offered + deadlineMs) { r.queued = false; complete(r, 'deadline'); continue; }
            if (model.equilibrium.mode === 'outage' && (r.ready > now || tokens < 1 || pending >= tuning.maxPending)) {
                r.queued = false; complete(r, 'fail-fast'); continue;
            }
            if (r.ready > now) { next = Math.min(next, r.ready); continue; }
            if (tokens >= 1 && pending < tuning.maxPending) { tokens -= 1; send(r); }
            else next = Math.min(next, now + Math.max(1, Math.ceil((1 - tokens) * 1000 / model.rate)));
        }
        // Compact stale entries, preserving FIFO of waiting attempts.
        for (let i = queue.length - 1; i >= 0; i--) if (!queue[i].queued || queue[i].completed) queue.splice(i, 1);
        if (queue.length) {
            if (workers.size < maxWorkers) next = Math.min(next, now + 1);
            if (Number.isFinite(next)) wake(next);
        }
    }
    function tick() {
        refill();
        const waiting = [...workers].filter(r => r.queued && r.ready <= now).length;
        model = paceEquilibrium(model, evidence.pressure(now, waiting, pending));
        for (let i = 0; i < 8; i++) { const o = evidence.read(now); if (!o) break; model = learnEquilibrium(model, o); }
        minRate = Math.min(minRate, model.rate); maxRate = Math.max(maxRate, model.rate);
        variance += Math.abs(model.rate - previousRate); previousRate = model.rate;
        if (scenario === 'mixed' && now >= 420000 && now <= 600000 && model.equilibrium.mode === 'normal') {
            normalRecovery++;
            if (model.equilibrium.recentMs > model.equilibrium.baselineMs * (1 + tuning.latencyTolerancePercent / 100)) gateClosed++;
        }
        if (trace) history.push({ now, rate: model.rate, waiting, pending, ...model.equilibrium });
        samples++;
        pump();
        if (now < duration + 90000) schedule(now + 1000, tick);
    }
    if (scenario === 'mixed') for (const item of arrivalPlan(true)) schedule(item.seconds * 1000, () => offer(item));
    else if (scenario === 'boundary') for (let user = 0; user < 100; user++) schedule(user, () => offer({ user }));
    else if (scenario === 'quiet') for (let at = 0; at < duration; at += 60000) schedule(at, () => offer({}));
    else for (let at = 0; at < duration; at += 20) schedule(at, () => offer({}));
    schedule(500 + rng() * 500, tick);
    let eventCount = 0;
    while (events.heap.length) {
        const e = events.pop(); now = e.at; e.fn();
        if (++eventCount > 3000000) throw Error('event budget exceeded');
    }
    const phase = scenario === 'mixed' ? records.filter(r => r.offered >= 420000) : records;
    const ok = phase.filter(r => r.status === 'ok');
    const failed = phase.filter(r => r.status !== 'ok');
    const result = {
        scenario, seed, offered: records.length, attempts, rejections, successes: records.filter(r => r.status === 'ok').length,
        failed: records.filter(r => r.status !== 'ok').length, phaseOffered: phase.length, phaseFailed: failed.length,
        missing: phase.filter(r => r.status === 'missing').length, deadlines: phase.filter(r => r.status === 'deadline').length,
        failFast: phase.filter(r => r.status === 'fail-fast').length,
        phaseFailureFraction: failed.length / Math.max(1, phase.length),
        replyP95Ms: percentile(ok.map(r => r.replyAt - r.offered), 0.95),
        lastMinuteRps: records.filter(r => r.replyAt >= duration - 60000 && r.replyAt < duration).length / 60,
        minRate, maxRate, finalRate: model.rate, rateVariationPerSecond: variance / (duration / 1000),
        rejectionFraction: rejections / Math.max(1, attempts), gateClosed, normalRecovery, eventCount,
        unresolved: records.filter(r => !r.completed).length,
        ...(trace ? { history, records } : {})
    };
    return result;
}
function evaluate(overrides, seeds = [1, 2], scenarios = ['mixed', 'boundary', 'slow-capacity', 'quiet', 'drift']) {
    const results = scenarios.flatMap(scenario => seeds.map(seed => simulate({ overrides, scenario, seed })));
    const scores = results.map(r => 100 * r.phaseFailureFraction + 25 * r.rejectionFraction + r.replyP95Ms / 10000 + 0.1 * r.rateVariationPerSecond);
    return { score: scores.reduce((a, b) => a + b, 0) / scores.length + Math.max(...scores) * 0.2, results };
}
module.exports = { Events, Evidence, random, simulate, evaluate, saved, dist };
if (require.main === module) {
    readline.createInterface({ input: process.stdin }).on('line', line => {
        try { const r = JSON.parse(line); process.stdout.write(JSON.stringify(r.scenario ? simulate(r) : evaluate(r.overrides, r.seeds, r.scenarios)) + '\n'); }
        catch (e) { process.stdout.write(JSON.stringify({ error: e.stack }) + '\n'); }
    });
}
