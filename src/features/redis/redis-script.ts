import { createHash } from 'crypto';
import Redis from 'ioredis';

/** Registers once per client; ioredis owns EVALSHA caching and NOSCRIPT recovery.
 * No new connections, retries or non-atomic GET/SET replacements are introduced. */
export class RedisScript<Args extends (string | number)[], Result> {
    readonly commandName: string;
    private readonly registered = new WeakSet<Redis>();

    constructor(
        readonly name: string,
        readonly numberOfKeys: number,
        readonly lua: string
    ) {
        this.commandName = `obf_${name}_${createHash('sha256').update(lua).digest('hex').slice(0, 16)}`;
    }

    execute(redis: Redis, ...args: Args): Promise<Result> {
        if (!this.registered.has(redis)) {
            redis.defineCommand(this.commandName, { numberOfKeys: this.numberOfKeys, lua: this.lua });
            this.registered.add(redis);
        }
        const client = redis as unknown as Record<string, (...values: Args) => Promise<Result>>;
        return client[this.commandName](...args);
    }
}
