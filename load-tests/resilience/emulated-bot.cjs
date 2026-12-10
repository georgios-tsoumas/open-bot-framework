/* Test-only Bot Framework compatible activity receiver. No production credentials or network targets. */
const http = require('node:http');

async function startEmulatedBot({ botToken, record, allowedOrigins }) {
    let behavior = { ackMs: 0, replyMs: 0, status: 200, reset: false, noReply: false, replyBytes: 0 };
    let active = 0;
    let peak = 0;
    const timers = new Set();
    const schedule = (fn, ms) => {
        const timer = setTimeout(() => {
            timers.delete(timer);
            fn();
        }, ms);
        timers.add(timer);
    };
    const server = http.createServer(async (req, res) => {
        if (req.method !== 'POST' || req.url !== '/api/webchat-events') {
            res.writeHead(404).end();
            return;
        }
        try {
            const chunks = [];
            let size = 0;
            for await (const chunk of req) {
                size += chunk.length;
                if (size > 1024 * 1024) throw new Error('test input too large');
                chunks.push(chunk);
            }
            const activity = JSON.parse(Buffer.concat(chunks).toString());
            if (!allowedOrigins.has(new URL(activity.serviceUrl).origin)) throw new Error('unapproved callback origin');
            const trace = activity.channelData?.emulation?.trace;
            const config = { ...behavior };
            active++;
            peak = Math.max(peak, active);
            const log = (event, extra = {}) => record({ event, trace, activityId: activity.id, ...extra });
            log('bot_received', { behavior: config });
            res.once('close', () => {
                active--;
                log('bot_connection_closed', { acknowledged: res.writableFinished });
            });
            schedule(() => {
                if (config.reset) {
                    log('bot_reset');
                    res.destroy();
                    return;
                }
                log('bot_ack_attempt', { status: config.status, alreadyClosed: res.destroyed });
                if (!res.destroyed) res.writeHead(config.status, { 'content-type': 'application/json' }).end('{}');
            }, config.ackMs);
            if (!config.noReply)
                schedule(() => {
                    void (async () => {
                        // Same envelope and callback route a Bot Framework compatible bot client uses to reply.
                        const reply = {
                            type: 'message',
                            text: 'Hello from George!' + 'x'.repeat(config.replyBytes),
                            serviceUrl: activity.serviceUrl,
                            conversation: activity.conversation,
                            from: activity.recipient,
                            recipient: activity.from,
                            locale: activity.locale,
                            replyToId: activity.id,
                            channelData: { emulation: { trace } }
                        };
                        log('bot_callback_start');
                        const response = await fetch(
                            `${activity.serviceUrl}/v3/conversations/${encodeURIComponent(activity.conversation.id)}/activities/${encodeURIComponent(activity.id)}`,
                            {
                                method: 'POST',
                                headers: { authorization: `Bearer ${botToken}`, 'content-type': 'application/json' },
                                body: JSON.stringify(reply),
                                signal: AbortSignal.timeout(10000)
                            }
                        );
                        await response.text();
                        log('bot_callback_end', { status: response.status });
                    })().catch(error => log('bot_callback_error', { error: error.message }));
                }, config.replyMs);
        } catch (error) {
            record({ event: 'bot_input_error', error: error.message });
            res.writeHead(400).end();
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${server.address().port}/api/webchat-events`,
        setToken(token) {
            botToken = token;
        },
        configure(next) {
            behavior = { ackMs: 0, replyMs: 0, status: 200, reset: false, noReply: false, replyBytes: 0, ...next };
        },
        metrics: () => ({ active, peak }),
        async close() {
            timers.forEach(clearTimeout);
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
    };
}
module.exports = { startEmulatedBot };
