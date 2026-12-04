const fs = require('node:fs');
const path = require('node:path');
for (const directory of process.argv.slice(2)) {
    const metrics = fs
        .readFileSync(path.join(directory, 'metrics.ndjson'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(JSON.parse);
    const stages = [...new Set(metrics.map(row => row.stage))];
    const result = stages.map(stage => ({
        stage,
        replicas: [0, 1, 2].map(replica => {
            const rows = metrics.filter(row => row.stage === stage && row.replica === replica);
            const max = field => Math.max(0, ...rows.map(row => row[field] || 0));
            return {
                replica,
                samples: rows.length,
                peakSockets: max('actualSockets'),
                lastSockets: rows.at(-1)?.actualSockets,
                peakReportedSockets: max('reportedSockets'),
                peakRssMB: +(max('rss') / 1048576).toFixed(1),
                lastRssMB: +((rows.at(-1)?.rss || 0) / 1048576).toFixed(1),
                peakHeapMB: +(max('heapUsed') / 1048576).toFixed(1),
                peakBufferedMB: +(max('bufferedBytes') / 1048576).toFixed(2),
                lastBufferedMB: +((rows.at(-1)?.bufferedBytes || 0) / 1048576).toFixed(2),
                peakEventLoopP99Ms: +max('eventLoopP99Ms').toFixed(2),
                peakBotInflight: rows.some(row => 'botInflight' in row) ? max('botInflight') : null,
                peakHttpSockets: rows.some(row => 'outboundHttpSockets' in row) ? max('outboundHttpSockets') : null,
                lastGateway: rows.at(-1)?.gateway
            };
        })
    }));
    fs.writeFileSync(path.join(directory, 'resources.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ run: path.basename(directory), resources: result }));
}
