/* Test-only backend. Local callback URLs and an ephemeral test JWT only. */
const http = require('node:http');
let tokens = 2,
    stamp = Date.now(),
    sequence = 0;
const timers = new Set();
const rate = Number(process.env.FLEET_NODE_RPS || 4);
const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const a = JSON.parse(raw);
    if (new URL(a.serviceUrl).hostname !== '127.0.0.1') {
        res.writeHead(400).end();
        return;
    }
    const now = Date.now();
    tokens = Math.min(2, tokens + ((now - stamp) * rate) / 1000);
    stamp = now;
    if (tokens < 1) {
        res.writeHead(502).end('{}');
        return;
    }
    tokens--;
    res.writeHead(200).end('{}');
    const delay = ++sequence % 20 === 0 ? 200 : 8000;
    const timer = setTimeout(async () => {
        timers.delete(timer);
        try {
            const result = await fetch(
                `${a.serviceUrl}/v3/conversations/${encodeURIComponent(a.conversation.id)}/activities/${encodeURIComponent(a.id)}`,
                {
                    method: 'POST',
                    headers: {
                        authorization: `Bearer ${process.env.FLEET_TEST_TOKEN}`,
                        'content-type': 'application/json'
                    },
                    body: JSON.stringify({
                        type: 'message',
                        text: 'Hello from George!',
                        from: a.recipient,
                        recipient: a.from,
                        replyToId: a.id
                    }),
                    signal: AbortSignal.timeout(5000)
                }
            );
            await result.text();
            process.send?.({ type: 'reply', id: a.id, at: Date.now(), status: result.status });
        } catch {
            process.send?.({ type: 'callback-error', id: a.id, at: Date.now() });
        }
    }, delay);
    timers.add(timer);
});
server.listen(0, '127.0.0.1', () =>
    process.send?.({ type: 'ready', url: `http://127.0.0.1:${server.address().port}/bot` })
);
process.on('message', async value => {
    if (value !== 'stop') return;
    for (const t of timers) clearTimeout(t);
    server.closeAllConnections();
    server.close(() => process.exit(0));
});
process.on('disconnect', () => process.exit(0));
