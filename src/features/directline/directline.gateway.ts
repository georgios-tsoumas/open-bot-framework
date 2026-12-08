import {
    BadRequestException,
    BeforeApplicationShutdown,
    Inject,
    Injectable,
    Logger,
    OnModuleInit,
    UnauthorizedException
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IncomingMessage } from 'http';
import Redis from 'ioredis';
import { WebSocket, WebSocketServer } from 'ws';
import { REDIS_SUBSCRIBER } from '../redis/redis.constants';
import { DrainStateService } from '../health/drain-state.service';
import { SocketLoadService } from '../health/socket-load.service';
import { ACTIVITY_RETENTION_MS, ActivityStoreService } from './activity-store.service';
import {
    ActivitySetFrame,
    CHANNEL_PREFIX,
    ConversationMessage,
    compareDeliveryCursors,
    conversationChannel,
    isDeliveryCursor,
    isWatermark,
    StoredActivity,
    toFrame
} from './conversation-stream.types';
import { DirectlineTokenService } from './dirtectline-token.service';
import { SocketLimits } from './socket-limits';

// RFC 6455 close codes
const GOING_AWAY = 1001; // pod shutting down; DirectLine clients reconnect
const POLICY_VIOLATION = 1008; // bad or missing token
const INTERNAL_ERROR = 1011; // could not replay or lost Redis; the client reconnects and replays

const STREAM_PATH = /^\/v3\/directline\/conversations\/([^/]+)\/stream$/;

interface SocketState {
    ws: WebSocket;
    subscription: Promise<unknown>;
    /** Retained for the replay window because publication can arrive after replay has finished. */
    replayed: Set<number>;
    replayExpiresAt: number;
    /** True while stored activities are being replayed; live messages wait in `queued`. */
    replaying: boolean;
    queued: ConversationMessage[];
    /** Highest legacy activity sequence sent before switching to delivery cursors. */
    lastSeq: number;
    lastCursor?: string;
    queuedBytes: number;
}

interface TransportState {
    alive: boolean;
    pendingBytes: number;
    pendingSince: number;
    closeTimer?: NodeJS.Timeout;
}

/**
 * DirectLine stream websockets, served on their own port (SOCKET_PORT).
 *
 * Any replica can receive a bot reply. Replies are stored in Redis and published on the
 * conversation's channel; this pod subscribes to the channels of the conversations whose sockets it
 * holds. On connect it replays stored activities after the client's watermark.
 */
@Injectable()
export class DirectLineGateway implements OnModuleInit, BeforeApplicationShutdown {
    private readonly logger = new Logger(this.constructor.name);
    private wss?: WebSocketServer;
    // Conversation id to socket, for sockets held by this pod
    private readonly sockets = new Map<string, SocketState>();
    private readonly socketPort: number;
    private readonly drainMs: number;
    private readonly limits: SocketLimits;
    private readonly transports = new Map<WebSocket, TransportState>();
    private reservedBytes = 0;
    private heartbeat?: NodeJS.Timeout;
    private watchdog?: NodeJS.Timeout;

    constructor(
        private readonly directLineTokenService: DirectlineTokenService,
        private readonly activityStore: ActivityStoreService,
        @Inject(REDIS_SUBSCRIBER) private readonly subscriber: Redis,
        private readonly drainState: DrainStateService,
        private readonly socketLoad: SocketLoadService,
        configService: ConfigService
    ) {
        this.socketPort = Number(configService.get<string>('SOCKET_PORT'));
        this.drainMs = Number(configService.get<string>('SHUTDOWN_DRAIN_MS') ?? 5000);
        this.limits = new SocketLimits(configService);
    }

    /**
     * Fails startup when SOCKET_PORT cannot be bound. A pod without its websocket server would pass
     * readiness and take traffic while no client could stream; failing lets k8s restart it instead.
     */
    async onModuleInit(): Promise<void> {
        this.subscriber.on('message', (channel: string, message: string) => this.onChannelMessage(channel, message));
        this.subscriber.on('close', () => this.onSubscriberClosed());
        const wss = new WebSocketServer({
            port: this.socketPort,
            maxPayload: this.limits.maxPayload,
            perMessageDeflate: false,
            verifyClient: ({ req }, done) => {
                if (this.drainState.isDraining() || this.socketLoad.isFull()) {
                    this.socketLoad.increment('admissionRejected');
                    done(false, 503, 'Gateway at capacity');
                } else {
                    done(this.acceptsUpgrade(req), 401, 'Invalid stream credentials');
                }
            }
        });
        this.wss = wss;
        wss.on('connection', (ws: WebSocket, req: IncomingMessage) => void this.handleConnection(ws, req));
        await new Promise<void>((resolve, reject) => {
            const onError = (err: Error) => {
                wss.off('listening', onListening);
                reject(new Error(`WebSocket server cannot listen on ${this.socketPort}: ${err.message}`));
            };
            const onListening = () => {
                wss.off('error', onError);
                resolve();
            };
            wss.once('error', onError);
            wss.once('listening', onListening);
        });
        this.logger.log(`WebSocket server listening on ${this.socketPort}`);
        this.heartbeat = setInterval(() => this.checkHeartbeat(), this.limits.heartbeatMs);
        this.watchdog = setInterval(() => this.checkSendDeadlines(), Math.min(1000, this.limits.sendTimeoutMs));
        this.heartbeat.unref();
        this.watchdog.unref();
        wss.once('close', () => {
            clearInterval(this.heartbeat);
            clearInterval(this.watchdog);
        });
        wss.on('error', (err: Error) => {
            this.logger.error({ err }, `WebSocket error ${err}`);
        });
    }

    /** Refuse upgrades to other paths, and new sockets while the pod drains for shutdown. */
    acceptsUpgrade(req: IncomingMessage): boolean {
        if (this.drainState.isDraining() || this.socketLoad.isFull()) return false;
        try {
            const url = new URL(req.url ?? '', 'http://obf');
            const payload = this.directLineTokenService.verifyDirectLineToken(url.searchParams.get('t') ?? '');
            return url.pathname.match(STREAM_PATH)?.[1] === payload.conv;
        } catch {
            return false;
        }
    }

    async handleConnection(ws: WebSocket, req: IncomingMessage): Promise<void> {
        this.trackTransport(ws);
        let conv: string;
        let afterSeq: number | string;
        try {
            const parsedUrl = new URL(`wss://server${req?.url ?? ''}`);
            const token = parsedUrl.searchParams.get('t');
            if (token === null) {
                throw new UnauthorizedException('Missing token');
            }
            const directLineTokenPayload = this.directLineTokenService.verifyDirectLineToken(token);
            const match = parsedUrl.pathname.match(STREAM_PATH);
            if (!match || match[1] !== directLineTokenPayload.conv) {
                throw new BadRequestException('Erroneous link');
            }
            conv = directLineTokenPayload.conv;
            // No watermark: replay everything stored
            const watermark = parsedUrl.searchParams.get('watermark');
            afterSeq = isDeliveryCursor(watermark) ? watermark : isWatermark(watermark) ? Number(watermark) : -1;
        } catch (e: unknown) {
            // Expired or malformed stream credentials are routine client noise.
            this.logger.debug(`Web-socket refused: ${e instanceof Error ? e.message : String(e)}`);
            ws.send(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
            this.closeSocket(ws, POLICY_VIOLATION);
            return;
        }

        // A newer socket for the same conversation replaces this one; only remove the entry we own.
        // The channel subscription belongs to the map entry, so a replacement keeps it.
        const previous = this.sockets.get(conv);
        const state: SocketState = {
            ws,
            subscription: Promise.resolve(),
            replayed: new Set(),
            replayExpiresAt: 0,
            replaying: true,
            queued: [],
            lastSeq: typeof afterSeq === 'number' ? afterSeq : -1,
            lastCursor: typeof afterSeq === 'string' ? afterSeq : undefined,
            queuedBytes: 0
        };
        this.sockets.set(conv, state);
        if (previous) {
            this.clearQueue(previous);
            this.socketLoad.increment('replaced');
            this.closeSocket(previous.ws, GOING_AWAY);
        }
        this.logger.verbose(`Web-socket connected for conversation ${conv}`);
        ws.on('close', () => this.onClose(conv, ws));

        // Seqs sent in the replay, so a queued live copy of the same activity is not sent twice
        const replayed = state.replayed;
        const replayTimer = setTimeout(() => {
            this.socketLoad.increment('replayTimeout');
            // The client reconnects and replays; repeated timeouts point at a slow Redis or reader.
            this.logger.warn({ obf: { conversation_id: conv } }, 'Replay timed out; closing the socket');
            this.clearQueue(state);
            this.closeSocket(ws, INTERNAL_ERROR);
        }, this.limits.replayTimeoutMs);
        replayTimer.unref();
        try {
            state.subscription = previous
                ? previous.subscription
                : this.subscriber.subscribe(conversationChannel(conv));
            await state.subscription;
            if (this.sockets.get(conv) !== state || ws.readyState !== WebSocket.OPEN) return;
            for await (const stored of this.activityStore.replayPages(conv, afterSeq, this.limits.replayPageSize)) {
                if (this.sockets.get(conv) !== state || ws.readyState !== WebSocket.OPEN) break;
                if (!stored.length) continue;
                if (!(await this.sendReplayPage(ws, stored))) break;
                stored.filter(s => !s.cursor).forEach(s => replayed.add(s.seq));
                state.replayExpiresAt = Date.now() + ACTIVITY_RETENTION_MS;
                state.lastSeq = Math.max(state.lastSeq, stored[stored.length - 1].seq);
                state.lastCursor = stored[stored.length - 1].cursor ?? state.lastCursor;
            }
        } catch (e: unknown) {
            this.logger.error(
                { err: e, obf: { conversation_id: conv } },
                `Replay failed for conversation ${conv}: ${String(e)}`
            );
            this.closeSocket(ws, INTERNAL_ERROR);
        } finally {
            clearTimeout(replayTimer);
            state.replaying = false;
            const queued = state.queued;
            this.clearQueue(state);
            if (this.sockets.get(conv) === state && ws.readyState === WebSocket.OPEN) {
                for (const message of queued) this.sendLive(state, message);
            }
            if (!this.sockets.has(conv)) await this.unsubscribe(conv);
        }
        // The socket may have closed while we were subscribing; drop a subscription nobody uses
        if (!this.sockets.has(conv)) {
            await this.unsubscribe(conv);
        }
    }

    onChannelMessage(channel: string, raw: string) {
        if (!channel.startsWith(CHANNEL_PREFIX)) {
            return;
        }
        const state = this.sockets.get(channel.slice(CHANNEL_PREFIX.length));
        if (!state || state.ws.readyState !== WebSocket.OPEN) {
            return;
        }
        let message: ConversationMessage;
        try {
            message = JSON.parse(raw) as ConversationMessage;
        } catch (err: unknown) {
            // A bot reply is lost for this live socket, and only a publisher bug can cause it.
            this.logger.error({ err }, `Dropping malformed message on ${channel}`);
            return;
        }
        if (state.replaying) {
            // Ephemeral typing is not replayed and may be discarded under pressure.
            if (message.seq === null) return;
            const bytes = Buffer.byteLength(raw);
            if (
                state.queuedBytes + bytes > this.limits.replayBytes ||
                this.reservedBytes + bytes > this.limits.processBytes
            ) {
                this.socketLoad.increment('replayOverflow');
                this.logger.warn(
                    { obf: { conversation_id: channel.slice(CHANNEL_PREFIX.length) } },
                    'Replay queue overflow; closing the socket'
                );
                this.clearQueue(state);
                this.closeSocket(state.ws, 1013);
                return;
            }
            state.queued.push(message);
            state.queuedBytes += bytes;
            this.reserve(bytes);
            return;
        }
        this.sendLive(state, message);
    }

    /**
     * Messages published while the subscriber was disconnected are never delivered, and the socket
     * would not notice. Close held sockets so clients reconnect with their watermark and replay.
     */
    onSubscriberClosed() {
        if (this.sockets.size === 0) {
            return;
        }
        this.logger.warn(`Redis subscriber disconnected; closing ${this.sockets.size} sockets for replay`);
        for (const { ws } of this.sockets.values()) {
            this.closeSocket(ws, INTERNAL_ERROR);
        }
    }

    /**
     * Rolling deploy: stop taking traffic, give k8s time to remove this pod from endpoints, then close
     * sockets with 1001. DirectLine clients reconnect to another pod and replay from the store.
     * Runs before the HTTP server and the Redis clients close.
     */
    async beforeApplicationShutdown() {
        this.drainState.start();
        clearInterval(this.heartbeat);
        clearInterval(this.watchdog);
        this.logger.log(`Draining for ${this.drainMs} ms`);
        await new Promise(resolve => setTimeout(resolve, this.drainMs));
        for (const ws of this.transports.keys()) {
            this.closeSocket(ws, GOING_AWAY);
        }
        if (this.transports.size) await new Promise(resolve => setTimeout(resolve, this.limits.closeMs));
        for (const ws of this.transports.keys()) ws.terminate();
        for (const state of this.sockets.values()) this.clearQueue(state);
        this.sockets.clear();
        this.socketLoad.update(this.transports.size);
        await this.subscriber
            .unsubscribe()
            .catch((e: unknown) => this.logger.warn({ err: e }, `Unsubscribe failed: ${String(e)}`));
        if (this.wss) await new Promise<void>(resolve => this.wss!.close(() => resolve()));
    }

    private onClose(conv: string, ws: WebSocket) {
        if (this.sockets.get(conv)?.ws !== ws) {
            return;
        }
        this.clearQueue(this.sockets.get(conv)!);
        this.sockets.delete(conv);
        void this.unsubscribe(conv);
    }

    private async unsubscribe(conv: string) {
        try {
            await this.subscriber.unsubscribe(conversationChannel(conv));
        } catch (e: unknown) {
            this.logger.warn({ err: e }, `Unsubscribe failed for conversation ${conv}: ${String(e)}`);
        }
    }

    /**
     * Delivery cursors order new messages and suppress replay/live duplicates. Legacy messages keep
     * their prior monotonic-watermark behavior and never overwrite a versioned cursor.
     */
    private sendLive(state: SocketState, message: ConversationMessage) {
        if (isDeliveryCursor(message.cursor)) {
            if (state.lastCursor && compareDeliveryCursors(message.cursor, state.lastCursor) <= 0) {
                return;
            }
            this.send(state.ws, toFrame(message));
            state.lastCursor = message.cursor;
            return;
        }
        if (Date.now() >= state.replayExpiresAt) {
            state.replayed.clear();
        }
        if (message.seq !== null && state.replayed.has(message.seq)) {
            return;
        }
        if (message.seq !== null && (state.lastCursor || message.seq <= state.lastSeq)) {
            this.send(state.ws, { activities: [message.activity] });
            return;
        }
        this.send(state.ws, toFrame(message));
        if (message.seq !== null) {
            state.lastSeq = message.seq;
        }
    }

    private async sendReplayPage(ws: WebSocket, stored: StoredActivity[]): Promise<boolean> {
        // Bound each frame by bytes as well as the Redis page's count. Await writes so replay does
        // not create a burst of pending frames for an otherwise healthy reader.
        let batch: StoredActivity[] = [];
        let bytes = 0;
        const flush = () =>
            new Promise<boolean>(resolve => {
                const last = batch[batch.length - 1];
                const accepted = this.send(
                    ws,
                    { activities: batch.map(entry => entry.activity), watermark: last.cursor ?? String(last.seq) },
                    resolve
                );
                if (!accepted) resolve(false);
            });
        for (const entry of stored) {
            const size = Buffer.byteLength(JSON.stringify(entry.activity));
            if (batch.length && bytes + size > Math.min(256 * 1024, this.limits.socketBytes / 2)) {
                if (!(await flush())) return false;
                batch = [];
                bytes = 0;
            }
            batch.push(entry);
            bytes += size;
        }
        return !batch.length || (await flush());
    }

    private send(ws: WebSocket, frame: ActivitySetFrame, complete?: (success: boolean) => void): boolean {
        const transport = this.transports.get(ws);
        if (!transport || ws.readyState !== WebSocket.OPEN) return false;
        const data = JSON.stringify(frame);
        const bytes = Buffer.byteLength(data);
        if (
            Math.max(transport.pendingBytes, ws.bufferedAmount || 0) + bytes > this.limits.socketBytes ||
            this.reservedBytes + bytes > this.limits.processBytes
        ) {
            this.socketLoad.increment('slowReader');
            this.logger.debug('Slow reader; closing the socket');
            this.closeSocket(ws, 1013);
            return false;
        }
        if (!transport.pendingBytes) transport.pendingSince = Date.now();
        transport.pendingBytes += bytes;
        this.reserve(bytes);
        try {
            ws.send(data, error => {
                complete?.(!error);
                if (this.transports.get(ws) !== transport) return;
                transport.pendingBytes -= bytes;
                this.reserve(-bytes);
                if (error) {
                    this.socketLoad.increment('sendError');
                    this.logger.debug({ err: error }, 'Socket send failed; closing the socket');
                    this.closeSocket(ws, INTERNAL_ERROR);
                }
            });
        } catch (err: unknown) {
            transport.pendingBytes -= bytes;
            this.reserve(-bytes);
            this.logger.debug({ err }, 'Socket send failed; closing the socket');
            this.closeSocket(ws, INTERNAL_ERROR);
            return false;
        }
        return true;
    }

    private reserve(bytes: number) {
        this.reservedBytes += bytes;
        this.socketLoad.buffers(this.reservedBytes, this.limits.processBytes);
    }

    private clearQueue(state: SocketState) {
        this.reserve(-state.queuedBytes);
        state.queuedBytes = 0;
        state.queued = [];
    }

    private trackTransport(ws: WebSocket) {
        const transport: TransportState = { alive: true, pendingBytes: 0, pendingSince: 0 };
        this.transports.set(ws, transport);
        this.socketLoad.update(this.transports.size);
        ws.on('pong', () => {
            transport.alive = true;
        });
        ws.on('error', (err: Error) => {
            this.socketLoad.increment('transportError');
            this.logger.debug({ err }, 'Socket transport error; closing the socket');
            this.closeSocket(ws, INTERNAL_ERROR);
        });
        ws.once('close', () => {
            clearTimeout(transport.closeTimer);
            this.reserve(-transport.pendingBytes);
            transport.pendingBytes = 0;
            this.transports.delete(ws);
            this.socketLoad.update(this.transports.size);
        });
    }

    private closeSocket(ws: WebSocket, code: number) {
        const transport = this.transports.get(ws);
        if (!transport || transport.closeTimer) return;
        transport.closeTimer = setTimeout(() => ws.terminate(), this.limits.closeMs);
        transport.closeTimer.unref();
        ws.close(code);
    }

    private checkHeartbeat() {
        for (const [ws, transport] of this.transports) {
            if (ws.readyState !== WebSocket.OPEN) continue;
            if (!transport.alive) {
                this.socketLoad.increment('heartbeatExpired');
                this.logger.debug('Socket heartbeat expired; terminating');
                ws.terminate();
                continue;
            }
            transport.alive = false;
            ws.ping();
        }
    }

    private checkSendDeadlines() {
        for (const [ws, transport] of this.transports) {
            if (
                ws.readyState === WebSocket.OPEN &&
                transport.pendingBytes &&
                Date.now() - transport.pendingSince > this.limits.sendTimeoutMs
            ) {
                this.socketLoad.increment('sendTimeout');
                this.logger.debug('Socket send timed out; closing the socket');
                this.closeSocket(ws, 1013);
            }
        }
    }
}
