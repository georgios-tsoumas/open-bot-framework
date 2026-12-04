/* Summarize completed local runs without printing credentials or activity payloads. */
const fs = require('node:fs');
const path = require('node:path');
const percentile = (values, p) =>
    values.length
        ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]
        : null;
const lines = file =>
    fs
        .readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line));
for (const directory of process.argv.slice(2)) {
    const summary = JSON.parse(fs.readFileSync(path.join(directory, 'summary.json'), 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
    // Older harness manifests omitted workload-specific metadata; derive it from their recorded stage.
    if (!manifest.workload) {
        manifest.workload = summary.some(row => row.stage === 'slow_readers')
            ? 'slow-readers'
            : summary.some(row => row.stage === 'immediate')
              ? 'delays'
              : 'linger';
        manifest.connections =
            manifest.workload === 'slow-readers' ? 20 : manifest.workload === 'delays' ? 12 : manifest.connections;
        manifest.offeredMessagesPerSecond =
            manifest.workload === 'slow-readers' ? 100 : manifest.workload === 'delays' ? null : 50;
        fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2));
    }
    const events = lines(path.join(directory, 'trace.ndjson'));
    const metrics = lines(path.join(directory, 'metrics.ndjson'));
    const rows = new Map(),
        roles = {};
    let badSuccessBody = 0,
        successBeforeAck = 0,
        badBotError = 0;
    const queueMs = [],
        closeCodes = {};
    for (const e of events) {
        if (e.trace) {
            const row = rows.get(e.trace) || [];
            row.push(e);
            rows.set(e.trace, row);
        }
        if (e.event === 'client_close') closeCodes[e.code] = (closeCodes[e.code] || 0) + 1;
        if (e.event === 'client_post_end') {
            const body = JSON.parse(e.body);
            if (e.status === 200 && (Object.keys(body).join(',') !== 'id' || typeof body.id !== 'string'))
                badSuccessBody++;
            if (
                e.status === 502 &&
                JSON.stringify(body) !==
                    JSON.stringify({
                        error: { code: 'BotError', message: 'Failed to send activity: bot returned an error' }
                    })
            )
                badBotError++;
        }
    }
    let duplicateReplies = 0;
    for (const row of rows.values()) {
        const find = name => row.find(e => e.event === name);
        const start = find('client_post_start'),
            bot = find('bot_received'),
            ack = find('bot_ack_attempt'),
            end = find('client_post_end');
        if (start && bot) queueMs.push(bot.time - start.time);
        if (end?.status === 200 && (!ack || end.time < ack.time)) successBeforeAck++;
        duplicateReplies += Math.max(0, row.filter(e => e.event === 'client_reply').length - 1);
    }
    // Include replies arriving after a stage summary but before the full trace drained.
    const ordered = [...rows.values()].filter(row => row.some(event => event.event === 'client_post_start'));
    let offset = 0;
    const settledSummary = summary.map(stage => {
        const selected = ordered.slice(offset, (offset += stage.messages));
        let replyDespitePostFailure = 0;
        const callbackTimes = [];
        const replyTimes = selected.flatMap(row => {
            const start = row.find(e => e.event === 'client_post_start'),
                reply = row.find(e => e.event === 'client_reply');
            const end = row.find(e => e.event === 'client_post_end'),
                callback = row.find(e => e.event === 'bot_callback_start');
            if (reply && end?.status !== 200) replyDespitePostFailure++;
            if (reply && callback) callbackTimes.push(reply.time - callback.time);
            return reply ? [reply.time - start.time] : [];
        });
        return {
            ...stage,
            replies: replyTimes.length,
            replyDespitePostFailure,
            replyP95Ms: percentile(replyTimes, 0.95),
            callbackToSocketP95Ms: percentile(callbackTimes, 0.95)
        };
    });
    for (const sample of metrics) {
        const key = sample.role || String(sample.replica);
        const result = (roles[key] ||= {
            peakRssMiB: 0,
            peakBufferedBytes: 0,
            peakSockets: 0,
            peakBotInflight: 0,
            peakRedisTcpConnections: 0,
            peakKafkaTcpConnections: 0,
            eventLoopP99MaxMs: 0
        });
        result.peakRssMiB = Math.max(result.peakRssMiB, sample.rss / 1048576);
        result.peakBufferedBytes = Math.max(result.peakBufferedBytes, sample.bufferedBytes || 0);
        result.peakSockets = Math.max(result.peakSockets, sample.actualSockets || sample.sockets || 0);
        result.peakBotInflight = Math.max(result.peakBotInflight, sample.botInflight || 0);
        result.peakRedisTcpConnections = Math.max(result.peakRedisTcpConnections, sample.redisTcpConnections || 0);
        result.peakKafkaTcpConnections = Math.max(result.peakKafkaTcpConnections, sample.kafkaTcpConnections || 0);
        result.eventLoopP99MaxMs = Math.max(result.eventLoopP99MaxMs, sample.eventLoopP99Ms || 0);
        if (sample.stage === 'slow_readers') {
            result.lastSlowReaderSockets = sample.actualSockets || sample.sockets || 0;
            result.lastSlowReaderBufferedBytes = sample.bufferedBytes || 0;
        }
    }
    const report = {
        run: path.basename(directory),
        manifest,
        summary,
        settledSummary,
        checks: { badSuccessBody, successBeforeAck, badBotError, duplicateReplies },
        dispatchDelayP95Ms: percentile(queueMs, 0.95),
        closeCodes,
        roles
    };
    fs.writeFileSync(path.join(directory, 'analysis.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
}
