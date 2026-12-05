import { ConversationScheduler } from './conversation-scheduler';

it('reserves buffer space across concurrent partition readers until queued work completes', async () => {
    const scheduler = new ConversationScheduler(1, 1);
    const releaseFirst = await scheduler.capacity();
    let secondAcquired = false;
    const second = scheduler.capacity().then(release => {
        secondAcquired = true;
        return release;
    });
    await Promise.resolve();
    expect(secondAcquired).toBe(false);
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => {
        finish = resolve;
    });
    const task = scheduler.submit('conversation', async () => {
        await blocked;
        return true;
    });
    releaseFirst();
    await Promise.resolve();
    expect(secondAcquired).toBe(false);
    finish();
    await task;
    const releaseSecond = await second;
    expect(secondAcquired).toBe(true);
    releaseSecond();
    await scheduler.drain();
    expect(scheduler.pending).toBe(0);
});

it('resizes without overlapping one conversation or interrupting active jobs', async () => {
    const scheduler = new ConversationScheduler(1, 8);
    const releases: Array<() => void> = [];
    const started: string[] = [];
    const job = (name: string) => async () => {
        started.push(name);
        await new Promise<void>(resolve => releases.push(resolve));
        return true;
    };
    const a = scheduler.submit('same', job('a'));
    const b = scheduler.submit('same', job('b'));
    const c = scheduler.submit('other', job('c'));
    await new Promise(resolve => setImmediate(resolve));
    expect(started).toEqual(['a']);
    scheduler.resize(3);
    await new Promise(resolve => setImmediate(resolve));
    expect(started).toEqual(['a', 'c']);
    scheduler.resize(1);
    releases.shift()!();
    await a;
    await new Promise(resolve => setImmediate(resolve));
    expect(started).toEqual(['a', 'c']);
    releases.shift()!();
    await c;
    await new Promise(resolve => setImmediate(resolve));
    expect(started).toEqual(['a', 'c', 'b']);
    releases.shift()!();
    await b;
    await scheduler.drain();
});
