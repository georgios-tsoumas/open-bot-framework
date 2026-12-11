const { fork } = require('node:child_process');
const path = require('node:path');

/** Twelve real local HTTP emulator processes, with per-process admission limits.
 * Killing selected processes loses their in-flight callbacks as a real crash would. */
class ReplicaFleet {
    constructor(token, emit) {
        this.token = token;
        this.emit = emit;
        this.nodes = [];
        this.next = 0;
    }
    async spawn(index) {
        const child = fork(path.join(__dirname, 'fleet-backend.cjs'), [], {
            env: { ...process.env, FLEET_TEST_TOKEN: this.token },
            stdio: ['ignore', 'ignore', 'pipe', 'ipc']
        });
        const node = { child, index, pending: new Set(), url: null };
        this.nodes[index] = node;
        child.stderr.on('data', () => {});
        child.on('message', event => {
            if (event.type === 'reply' || event.type === 'callback-error') {
                node.pending.delete(event.id);
                this.emit({ ...event, node: index });
            }
        });
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('fleet startup timeout')), 15000);
            child.on('message', event => {
                if (event.type === 'ready') {
                    clearTimeout(timer);
                    node.url = event.url;
                    resolve();
                }
            });
            child.once('exit', () => {
                if (!node.url) {
                    clearTimeout(timer);
                    reject(Error('fleet exited during startup'));
                }
            });
        });
    }
    async start() {
        for (let i = 0; i < 12; i++) await this.spawn(i);
    }
    async dispatch(a) {
        const ready = this.nodes.filter(n => n.url && n.child.exitCode === null && !n.child.killed);
        if (!ready.length) return 502;
        const node = ready[this.next++ % ready.length];
        node.pending.add(a.id);
        try {
            const r = await fetch(node.url, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(a),
                signal: AbortSignal.timeout(2000)
            });
            await r.text();
            if (!r.ok) node.pending.delete(a.id);
            return r.status;
        } catch {
            node.pending.delete(a.id);
            return 502;
        }
    }
    async kill(count) {
        for (const node of this.nodes.slice(0, count)) {
            node.url = null;
            const exit = new Promise(resolve => node.child.once('exit', resolve));
            node.child.kill('SIGKILL');
            await exit;
            for (const id of node.pending) this.emit({ type: 'dropped', id, at: Date.now(), node: node.index });
            node.pending.clear();
        }
        this.emit({ type: 'fleet-down', count, ready: 12 - count, at: Date.now() });
    }
    async restore(count) {
        for (let i = 0; i < count; i++) await this.spawn(i);
        this.emit({ type: 'fleet-restored', ready: 12, at: Date.now() });
    }
    async close() {
        await Promise.all(
            this.nodes.map(
                n =>
                    new Promise(resolve => {
                        if (n.child.exitCode !== null || n.child.signalCode !== null) return resolve();
                        n.child.once('exit', resolve);
                        n.child.send('stop');
                    })
            )
        );
    }
}
module.exports = { ReplicaFleet };
