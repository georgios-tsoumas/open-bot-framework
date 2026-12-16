import { RedisScript } from './redis-script';
import * as adaptive from './scripts/adaptive.scripts';
import * as endpoint from './scripts/endpoint.scripts';
import * as delivery from './scripts/delivery.scripts';
import * as admission from './scripts/admission.scripts';
import * as activity from './scripts/activity.scripts';

/** Named, typed atomic operations on the existing Redis connection. */
export class RedisCommands {
    static readonly reserveAdaptive = new RedisScript<
        [
            modelKey: string,
            budgetKey: string,
            requestKey: string,
            correlationKey: string,
            streamKey: string,
            registryKey: string,
            admissionKey: string,
            leasesKey: string,
            initialModel: string,
            base: string,
            windowMs: number,
            replyTimeoutMs: number,
            retentionMs: number,
            activityId: string,
            maxPending: number,
            retried: string,
            backoffPercent: number,
            settlingWindows: number,
            deadline: number,
            leaseMs: number,
            guardEnabled: string,
            capacitor: string,
            replyExpectation: 'required' | 'optional'
        ],
        number | [number, string]
    >('reserveAdaptive', 8, adaptive.reserveAdaptive);
    static readonly observeReply = new RedisScript<
        [correlationKey: string, replyToId: string, watermark: string],
        number
    >('observeReply', 1, adaptive.observeReply);
    static readonly finishReply = new RedisScript<
        [requestKey: string, admissionKey: string, leasesKey: string, outcome: string, wakeChannel: string],
        number
    >('finishReply', 3, adaptive.finishReply);
    static readonly scanConnections = new RedisScript<
        [registryKey: string, retentionMs: number, offset: number],
        string[]
    >('scanConnections', 1, adaptive.scanConnections);
    static readonly readCohort = new RedisScript<
        [
            modelKey: string,
            pendingKey: string,
            cohortsKey: string,
            budgetKey: string,
            windowMs: number,
            guardEnabled: string,
            retentionMs: number
        ],
        string[]
    >('readCohort', 4, adaptive.readCohort);
    static readonly commitCohort = new RedisScript<
        [
            modelKey: string,
            cohortKey: string,
            cohortsKey: string,
            previousModel: string,
            previousCohort: string,
            nextModel: string,
            retentionMs: number
        ],
        number
    >('commitCohort', 3, adaptive.commitCohort);
    static readonly readPressure = new RedisScript<
        [
            modelKey: string,
            pendingKey: string,
            admissionKey: string,
            windowMs: number,
            replyTimeoutMs: number,
            base: string,
            graceMs: number
        ],
        string[]
    >('readPressure', 3, adaptive.readPressure);
    static readonly readOperator = new RedisScript<[modelKey: string, base: string], string[]>(
        'readOperator',
        1,
        adaptive.readOperator
    );
    static readonly commitModel = new RedisScript<
        [
            modelKey: string,
            previousModel: string,
            nextModel: string,
            retentionMs: number,
            ...fuse: [] | [key: string, generation: string, last: number, release: string]
        ],
        number
    >('commitModel', 1, adaptive.commitModel);
    static readonly reserveEndpoint = new RedisScript<[budgetKey: string, rate: number, burst: number], number>(
        'reserveEndpoint',
        1,
        endpoint.reserveEndpoint
    );
    static readonly cooldownEndpoint = new RedisScript<
        [budgetKey: string, delayMs: number, retentionMs: number],
        number
    >('cooldownEndpoint', 1, endpoint.cooldownEndpoint);
    static readonly claimAttempt = new RedisScript<
        [
            attemptKey: string,
            retryKey: string,
            ownerKey: string,
            owner: string,
            retentionSeconds: number,
            nextAttemptAt: number,
            maxAttempts: number
        ],
        number
    >('claimAttempt', 3, delivery.claimAttempt);
    static readonly recordAttemptOutcome = new RedisScript<
        [
            attemptKey: string,
            retryKey: string,
            ownerKey: string,
            state: string,
            retentionSeconds: number,
            nextAttemptAt: number,
            outcome: string,
            owner: string,
            base: string,
            generation: string,
            fuseFailure: string,
            threshold: number,
            windowMs: number,
            ackRequest: string
        ],
        number
    >('recordAttemptOutcome', 3, delivery.recordAttemptOutcome);
    static readonly releaseOwner = new RedisScript<[ownerKey: string, owner: string], number>(
        'releaseOwner',
        1,
        delivery.releaseOwner
    );
    static readonly finalizeDelivery = new RedisScript<
        [
            attemptKey: string,
            statusKey: string,
            admissionKey: string,
            state: string,
            now: number,
            retentionSeconds: number,
            jobId: string,
            activityId: string,
            channel: string
        ],
        [string, string]
    >('finalizeDelivery', 3, delivery.finalizeDelivery);
    static readonly enqueueReceipt = new RedisScript<
        [
            receiptKey: string,
            admissionKey: string,
            maxPending: number,
            record: string,
            retentionSeconds: number,
            deadline: number,
            jobId: string,
            adaptiveBase: string
        ],
        string | null
    >('enqueueReceipt', 2, admission.enqueueReceipt);
    static readonly publishActivity = new RedisScript<
        [
            streamKey: string,
            receiptKey: string,
            sequence: string,
            activity: string,
            retentionMs: number,
            channel: string
        ],
        string
    >('publishActivity', 2, activity.publishActivity);
}
