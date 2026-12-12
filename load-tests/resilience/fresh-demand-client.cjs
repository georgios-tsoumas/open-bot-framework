const assert = require('node:assert/strict');
const { arrivalPlan } = require('./fresh-demand-profile.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(1, ms)));

/** Fixed arrivals, independent of POST/reply completion. Unique conversations
 * prevent client-side serialization from silently reducing offered demand. */
async function runFreshDemand({ start, api, openClient, options, events }) {
    const exchanges = [],
        rtts = [],
        pending = new Set();
    let successes = 0,
        missing = 0,
        httpErrors = 0,
        clientErrors = 0,
        prematureAcks = 0,
        peakPending = 0;
    async function send(item) {
        const offeredAt = Date.now();
        events.push({ event: 'offered', at: offeredAt, scheduledAt: start + item.seconds * 1000, ...item });
        let client;
        const exchange = { trace: item.trace, flow: item.flow, offeredAt, scheduledAt: start + item.seconds * 1000 };
        try {
            client = await openClient();
            exchange.begin = Date.now();
            const response = await fetch(`${api.url}/v3/directline/conversations/${client.conv}/activities`, {
                method: 'POST',
                headers: { authorization: `Bearer ${client.token}`, 'content-type': 'application/json' },
                body: JSON.stringify({
                    type: 'event',
                    name: 'start',
                    text: `flow:${item.flow}`,
                    from: { id: 'test-user' },
                    channelData: { emulation: { trace: item.trace, flow: item.flow } }
                }),
                signal: AbortSignal.timeout((options.dispatchTimeoutMs || 60000) + 5000)
            });
            exchange.ackAt = Date.now();
            exchange.status = response.status;
            const value = await response.json();
            if (!response.ok) {
                httpErrors++;
                return;
            }
            assert.deepEqual(Object.keys(value), ['id']);
            exchange.id = value.id;
            const ack = events.find(x => x.event === 'ack' && x.id === value.id);
            if (!ack || exchange.ackAt < ack.at) prematureAcks++;
            const deadline = Date.now() + options.clientReplyWaitMs;
            while (!client.replies.has(value.id) && Date.now() < deadline) await sleep(20);
            if (client.replies.has(value.id)) {
                exchange.replyAt = client.replies.get(value.id);
                successes++;
                rtts.push(exchange.replyAt - exchange.begin);
            } else {
                missing++;
                exchange.missingReply = true;
            }
        } catch (error) {
            clientErrors++;
            exchange.clientError = String(error.message);
        } finally {
            exchange.completedAt = Date.now();
            exchanges.push(exchange);
            client?.ws.terminate();
        }
    }
    for (const item of options.arrivalPlan || arrivalPlan(options.recoveryPhase)) {
        while (Date.now() < start + item.seconds * 1000)
            await sleep(Math.min(250, start + item.seconds * 1000 - Date.now()));
        // Abort visibly if the generator itself cannot sustain the workload.
        assert(pending.size < 6000, 'Open-loop generator exceeded 6000 pending requests');
        const promise = send(item).finally(() => pending.delete(promise));
        pending.add(promise);
        peakPending = Math.max(peakPending, pending.size);
    }
    await Promise.all(pending);
    return { successes, missing, httpErrors, clientErrors, prematureAcks, peakPending, rtts, exchanges };
}
module.exports = { runFreshDemand };
