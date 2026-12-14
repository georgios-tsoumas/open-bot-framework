import type Redis from 'ioredis';

/** Use the worker's existing subscriber. A hint only shortens a sleep.
 * The atomic Redis admission script still grants every permit. */
export class AdmissionWakeups {
    private readonly listeners = new Map<string, () => void>();

    constructor(
        private readonly subscriber: Redis,
        private readonly channel: string
    ) {}

    private readonly notify = (channel: string, key: string) => {
        if (channel === this.channel) this.listeners.get(key)?.();
    };

    async start() {
        await this.subscriber.subscribe(this.channel);
        this.subscriber.on('message', this.notify);
    }

    async stop() {
        this.subscriber.removeListener('message', this.notify);
        for (const wake of this.listeners.values()) wake();
        this.listeners.clear();
        await this.subscriber.unsubscribe(this.channel);
    }

    // Register before sending the Redis command. A promotion can race its response.
    watch(key: string) {
        let notified = false;
        let resume: (() => void) | undefined;
        const wake = () => {
            notified = true;
            resume?.();
        };
        this.listeners.set(key, wake);
        return {
            async wait(ms: number) {
                if (!notified) {
                    await new Promise<void>(resolve => {
                        const timer = setTimeout(resolve, ms);
                        resume = () => {
                            clearTimeout(timer);
                            resolve();
                        };
                    });
                }
                resume = undefined;
                notified = false;
            },
            close: () => {
                if (this.listeners.get(key) === wake) this.listeners.delete(key);
            }
        };
    }
}
