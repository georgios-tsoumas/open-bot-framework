import { Injectable } from '@nestjs/common';

@Injectable()
export class DispatchHealthService {
    producer = false;
    consumer?: boolean;
    apiLoad?: () => { waitingSends: number; maxWaitingSends: number };
    workerLoad?: () => {
        activeTasks: number;
        activeBotRequests: number;
        queuedTasks: number;
        pendingTasks: number;
        concurrency: number;
        bufferCapacity: number;
        oldestScheduledAgeMs: number;
        rateLimitedTasks?: number;
        endpointRatePerSecond?: number;
        endpointBurst?: number;
        overloadResponses?: number;
    };
    globalLoad?: () => Promise<{ pending: number; maxPending: number; earliestDeadlineRequestAgeMs: number | null }>;
    ready() {
        return this.producer && this.consumer !== false;
    }
}
