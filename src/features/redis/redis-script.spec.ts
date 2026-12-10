import Redis from 'ioredis';
import { randomUUID } from 'crypto';
import { RedisScript } from './redis-script';
import { RedisCommands } from './redis-commands';

it('registers once per client and preserves keys, values and errors without retrying', async () => {
    const invoke = jest.fn().mockResolvedValue(7);
    const defineCommand = jest.fn((name: string) => {
        client[name] = invoke;
    });
    const client: Record<string, unknown> = { defineCommand };
    const command = new RedisScript<[key: string, value: number], number>('test', 1, 'return ARGV[1]');
    expect(await command.execute(client as unknown as Redis, 'key', 7)).toBe(7);
    await command.execute(client as unknown as Redis, 'key', 8);
    expect(defineCommand).toHaveBeenCalledTimes(1);
    expect(defineCommand).toHaveBeenCalledWith(command.commandName, { numberOfKeys: 1, lua: command.lua });
    expect(invoke.mock.calls).toEqual([
        ['key', 7],
        ['key', 8]
    ]);
    const failure = new Error('connection lost');
    invoke.mockRejectedValueOnce(failure);
    await expect(command.execute(client as unknown as Redis, 'key', 9)).rejects.toBe(failure);
    expect(invoke).toHaveBeenCalledTimes(3);
});

const integration = process.env.OBF_TEST_REDIS_URI ? describe : describe.skip;
integration('named Redis commands against real Redis', () => {
    let redis: Redis, peer: Redis, key: string;
    beforeEach(async () => {
        redis = new Redis(process.env.OBF_TEST_REDIS_URI!);
        peer = redis.duplicate();
        key = `obf-command-test-${randomUUID()}`;
        await redis.set(key, 'before');
    });
    afterEach(async () => {
        await redis.del(key);
        await Promise.all([redis.quit(), peer.quit()]);
    });
    it('matches EVAL outcomes and fencing for concurrent model commits', async () => {
        const command = RedisCommands.commitModel;
        const [one, two] = await Promise.all([
            command.execute(redis, key, 'before', 'one', 60000),
            command.execute(peer, key, 'before', 'two', 60000)
        ]);
        expect(one + two).toBe(1);
        expect(await redis.get(key)).toBe(one ? 'one' : 'two');
        expect(await redis.pttl(key)).toBeGreaterThan(0);
        await redis.set(key, 'before');
        expect(await redis.eval(command.lua, command.numberOfKeys, key, 'wrong', 'after', 60000)).toBe(0);
        expect(await command.execute(redis, key, 'wrong', 'after', 60000)).toBe(0);
        expect(await redis.get(key)).toBe('before');
    });
    it('recovers after script-cache loss on the existing connection', async () => {
        // This suite requires a dedicated disposable test Redis.
        const command = RedisCommands.commitModel;
        expect(await command.execute(redis, key, 'before', 'one', 60000)).toBe(1);
        await redis.script('FLUSH');
        expect(await command.execute(redis, key, 'one', 'two', 60000)).toBe(1);
        expect(await redis.get(key)).toBe('two');
    });
});
