import { EventEmitter } from 'node:events';
import type Redis from 'ioredis';
import { AdmissionWakeups } from './admission-wakeups';

describe('FIFO head notifications', () => {
    const sub = Object.assign(new EventEmitter(), { subscribe: jest.fn(), unsubscribe: jest.fn() });
    const hints = new AdmissionWakeups(sub as unknown as Redis, 'admission');
    beforeEach(async () => {
        jest.useFakeTimers();
        await hints.start();
    });
    afterEach(async () => {
        await hints.stop();
        jest.useRealTimers();
    });
    it('never loses a promotion racing the admission response or wakes an unrelated request', async () => {
        const a = hints.watch('first'),
            b = hints.watch('second');
        sub.emit('message', 'other', 'second');
        sub.emit('message', 'admission', 'first');
        const done = jest.fn();
        const blocked = b.wait(250).then(done);
        await a.wait(250);
        expect(done).not.toHaveBeenCalled();
        sub.emit('message', 'admission', 'second');
        await blocked;
        expect(done).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
        a.close();
        b.close();
    });
    it('consumes coalesced hints once, then falls back to timed polling', async () => {
        const a = hints.watch('first');
        sub.emit('message', 'admission', 'first');
        sub.emit('message', 'admission', 'first');
        await a.wait(250);
        const done = jest.fn();
        const timer = a.wait(250).then(done);
        await jest.advanceTimersByTimeAsync(249);
        expect(done).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        await timer;
        expect(done).toHaveBeenCalledTimes(1);
        a.close();
    });
});
