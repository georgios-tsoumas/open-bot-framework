/** Resizes asynchronous dispatch slots inside the existing worker process.
 * Backpressure waits are not evidence that the worker needs more slots. */
export class ElasticWorkers {
    private idleWindows = 0;
    capacityLimited = false;
    constructor(
        readonly minimum: number,
        readonly maximum: number
    ) {
        if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || minimum < 1 || maximum < minimum)
            throw new Error('Invalid elastic worker bounds');
    }
    update(current: number, queued: number, averageHttpActive: number, pressure: boolean) {
        this.capacityLimited =
            pressure || (current >= this.maximum && queued > 0 && averageHttpActive >= current * 0.75);
        if (pressure) {
            this.idleWindows = 0;
            return Math.max(this.minimum, Math.floor(current * 0.75));
        }
        if (queued > 0 && averageHttpActive >= current * 0.75) {
            this.idleWindows = 0;
            return Math.min(this.maximum, current + Math.max(1, Math.ceil(current * 0.25)));
        }
        if (averageHttpActive < current * 0.35) this.idleWindows++;
        else this.idleWindows = 0;
        if (this.idleWindows >= 5) {
            this.idleWindows = 0;
            return Math.max(this.minimum, current - Math.max(1, Math.ceil(current * 0.25)));
        }
        return current;
    }
}
