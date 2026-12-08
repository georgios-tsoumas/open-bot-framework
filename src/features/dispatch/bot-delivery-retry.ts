import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { positiveInteger } from '../directline/socket-limits';
import { retryAfterMilliseconds } from './endpoint-dispatch-limiter';

/** Bounded at-least-once delivery: a timeout/reset can duplicate bot processing. */
export class BotDeliveryRetry {
    readonly maxAttempts: number;
    readonly baseMs: number;
    readonly maxMs: number;

    constructor(config: ConfigService) {
        this.maxAttempts = positiveInteger(config, 'BOT_DELIVERY_MAX_ATTEMPTS', 4);
        this.baseMs = positiveInteger(config, 'BOT_DELIVERY_RETRY_BASE_MS', 500);
        this.maxMs = positiveInteger(config, 'BOT_DELIVERY_RETRY_MAX_MS', 5000);
        if (this.maxMs < this.baseMs)
            throw new Error('BOT_DELIVERY_RETRY_MAX_MS must be >= BOT_DELIVERY_RETRY_BASE_MS');
    }

    retryable(error: unknown): boolean {
        if (!axios.isAxiosError(error)) return false;
        const status = error.response?.status;
        if (status !== undefined) return status === 429 || (status >= 500 && status <= 599);
        return [
            'ECONNRESET',
            'ECONNREFUSED',
            'ECONNABORTED',
            'ETIMEDOUT',
            'EPIPE',
            'EAI_AGAIN',
            'ENETUNREACH',
            'EHOSTUNREACH'
        ].includes(error.code || '');
    }

    /** Equal jitter prevents immediate retries; Retry-After is a minimum, never capped. */
    delay(attempt: number, retryAfter?: unknown, now = Date.now(), random = Math.random()): number {
        const ceiling = Math.min(this.maxMs, this.baseMs * 2 ** Math.min(30, Math.max(0, attempt - 1)));
        const jitter = Math.ceil(ceiling / 2 + (random * ceiling) / 2);
        return Math.max(jitter, retryAfterMilliseconds(retryAfter, now));
    }
}
