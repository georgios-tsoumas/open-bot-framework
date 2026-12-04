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
