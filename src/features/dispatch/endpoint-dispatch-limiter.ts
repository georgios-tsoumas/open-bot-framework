import { RedisCommands } from '../redis/redis-commands';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import Redis from 'ioredis';

const integer = (config: ConfigService, name: string, fallback: number, min: number) => {
    const raw = config.get<string | number>(name);
    const value = raw === undefined ? fallback : Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > 2147483647)
        throw new Error(`${name} must be an integer between ${min} and 2147483647`);
    return value;
};

/** Global token bucket per exact endpoint, using Redis time and the existing command connection.
 * Permits are spent before HTTP starts; ambiguous Redis outcomes never authorize a send.
 */
export class EndpointDispatchLimiter {
    readonly rate: number;
    readonly burst: number;
    readonly backoffMs: number;

    constructor(
        private readonly redis: Redis,
        config: ConfigService,
        private readonly prefix: string
    ) {
        this.rate = integer(config, 'BOT_DISPATCH_RATE_PER_SECOND', 0, 0);
        this.burst = integer(config, 'BOT_DISPATCH_BURST', 1, 1);
        this.backoffMs = integer(config, 'BOT_DISPATCH_BACKOFF_MS', 1000, 1);
    }

    key(endpoint: string) {
        const url = new URL(endpoint);
        url.hash = '';
        return `${this.prefix}:endpoint:${createHash('sha256').update(url.href).digest('hex')}`;
    }

    /** Zero grants one permit; a positive result is the earliest useful retry delay, not a reservation. */
    async acquire(endpoint: string, bypassStaticRate = false): Promise<number> {
        return Number(
            await RedisCommands.reserveEndpoint.execute(
                this.redis,
                this.key(endpoint),
                bypassStaticRate ? 0 : this.rate,
                this.burst
            )
        );
    }

    /** Explicit overload responses cool down all sends to the endpoint, including retries. */
    async feedback(endpoint: string, status: number | undefined, retryAfter: unknown): Promise<boolean> {
        if (status !== 429 && status !== 503) return false;
        const delay = Math.max(this.backoffMs, retryAfterMilliseconds(retryAfter));
        await RedisCommands.cooldownEndpoint.execute(
            this.redis,
            this.key(endpoint),
            delay,
            this.rate ? Math.ceil((this.burst * 1000) / this.rate) + 1000 : 60000
        );
        return true;
    }
}

export function retryAfterMilliseconds(value: unknown, now = Date.now()): number {
    if (typeof value !== 'string' && typeof value !== 'number') return 0;
    const text = String(value).trim();
    const ms = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
    // Invalid/unrepresentable values use the configured minimum backoff.
    return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
}
