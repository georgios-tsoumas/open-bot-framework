/** Bounded asynchronous work pool. A conversation occupies at most one active slot. */
export class ConversationScheduler {
    private readonly queues = new Map<
        string,
        Array<{
            run: () => Promise<boolean>;
            resolve: (value: boolean) => void;
            reject: (error: unknown) => void;
            queuedAt: number;
        }>
    >();
    private readonly ready: string[] = [];
    private readonly busy = new Set<string>();
    private readonly changed = new Set<() => void>();
    private active = 0;
    private reserved = 0;
    pending = 0;

    constructor(
        public concurrency: number,
        readonly maxPending: number
    ) {}

    async capacity() {
        while (this.pending + this.reserved >= this.maxPending) await this.waitForChange();
        this.reserved++;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.reserved--;
            this.changed.forEach(resolve => resolve());
            this.changed.clear();
        };
    }

    submit(key: string, run: () => Promise<boolean>): Promise<boolean> {
        return new Promise((resolve, reject) => {
            const queue = this.queues.get(key) || [];
            this.queues.set(key, queue);
            queue.push({ run, resolve, reject, queuedAt: Date.now() });
            this.pending++;
            if (queue.length === 1 && !this.busy.has(key)) this.ready.push(key);
            this.pump();
        });
    }

    /** Shrinking never interrupts active work or releases a conversation early. */
    resize(concurrency: number) {
        if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > this.maxPending)
            throw new Error('Invalid scheduler concurrency');
        this.concurrency = concurrency;
        this.pump();
    }

    private pump() {
        while (this.active < this.concurrency && this.ready.length) {
            const key = this.ready.shift()!;
            const queue = this.queues.get(key)!;
            const item = queue[0];
            this.active++;
            this.busy.add(key);
            void Promise.resolve()
                .then(item.run)
                .then(item.resolve, item.reject)
                .finally(() => {
                    queue.shift();
                    this.pending--;
                    this.active--;
                    this.busy.delete(key);
                    if (queue.length) this.ready.push(key);
                    else this.queues.delete(key);
                    this.changed.forEach(resolve => resolve());
                    this.changed.clear();
                    this.pump();
                });
        }
    }

    snapshot() {
        let oldest = Date.now();
        for (const queue of this.queues.values()) if (queue.length) oldest = Math.min(oldest, queue[0].queuedAt);
        return {
            activeTasks: this.active,
            queuedTasks: this.pending - this.active,
            pendingTasks: this.pending,
            concurrency: this.concurrency,
            bufferCapacity: this.maxPending,
            oldestScheduledAgeMs: Math.max(0, Date.now() - oldest)
        };
    }

    private waitForChange(): Promise<void> {
        return new Promise(resolve => this.changed.add(resolve));
    }

    async drain() {
        while (this.pending) await this.waitForChange();
    }
}
