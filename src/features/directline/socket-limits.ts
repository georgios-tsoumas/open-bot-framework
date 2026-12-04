import { ConfigService } from '@nestjs/config';

export function positiveInteger(config: ConfigService, name: string, fallback: number): number {
    const raw = config.get<string>(name);
    const value = raw === undefined || raw === '' ? fallback : Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(`${name} must be a positive integer`);
    }
    return value;
}

/** Limits bound user-space memory. Kernel socket buffers are monitored separately through RSS/OS metrics. */
export class SocketLimits {
    readonly socketBytes: number;
    readonly processBytes: number;
    readonly replayBytes: number;
    readonly replayPageSize: number;
    readonly replayTimeoutMs: number;
    readonly heartbeatMs: number;
    readonly closeMs: number;
    readonly sendTimeoutMs: number;
    readonly maxPayload: number;

    constructor(config: ConfigService) {
        this.socketBytes = positiveInteger(config, 'WS_MAX_BUFFERED_BYTES', 4 * 1024 * 1024);
        this.processBytes = positiveInteger(config, 'WS_MAX_TOTAL_BUFFERED_BYTES', 64 * 1024 * 1024);
        this.replayBytes = positiveInteger(config, 'WS_MAX_REPLAY_QUEUE_BYTES', 1024 * 1024);
        this.replayPageSize = positiveInteger(config, 'WS_REPLAY_PAGE_SIZE', 128);
        this.replayTimeoutMs = positiveInteger(config, 'WS_REPLAY_TIMEOUT_MS', 30000);
        this.heartbeatMs = positiveInteger(config, 'WS_HEARTBEAT_MS', 30000);
        this.closeMs = positiveInteger(config, 'WS_CLOSE_TIMEOUT_MS', 1000);
        this.sendTimeoutMs = positiveInteger(config, 'WS_SEND_TIMEOUT_MS', 10000);
        this.maxPayload = positiveInteger(config, 'WS_MAX_INBOUND_BYTES', 65536);
    }
}
