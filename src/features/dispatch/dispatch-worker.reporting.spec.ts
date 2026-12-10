import { Logger } from '@nestjs/common';
import { RedisCommands } from '../redis/redis-commands';
import { ConfigService } from '@nestjs/config';
import apm from '../../apm';
import { ActivityStoreService } from '../directline/activity-store.service';
import { DispatchWorkerService } from './dispatch-worker.service';
import { DeliveryState, DispatchRecord, DispatchService } from './dispatch.service';

/** Failure reporting of the worker, without Kafka: the delivery flow itself is covered by the integration suite. */
describe('DispatchWorkerService failure reporting', () => {
    const record = {
        jobId: 'job-1',
        data: { conversationId: 'conv-1', activity: { id: 'conv-1|0000001' } }
    } as unknown as DispatchRecord;
    const evaluate = jest.fn();
    const dispatch = {
        config: new ConfigService({}),
        redis: { eval: evaluate },
        prefix: 'test',
        adaptive: { enabled: false },
        kafka: { consumer: () => ({}) },
        groupId: 'group',
        retentionSeconds: 60,
        attemptKey: (id: string) => `attempt:${id}`,
        statusKey: (id: string) => `status:${id}`,
        admissionKey: () => 'pending',
        completionChannel: () => 'completed'
    } as unknown as DispatchService;
    type Internals = {
        finish(record: DispatchRecord, state: DeliveryState, failure?: object): Promise<void>;
        deliver(record: DispatchRecord, valid: () => boolean): Promise<boolean>;
        process(record: DispatchRecord, valid: () => boolean): Promise<boolean>;
    };
    let worker: Internals;
    let error: jest.SpyInstance<unknown, unknown[]>;
    let warn: jest.SpyInstance<unknown, unknown[]>;
    let debug: jest.SpyInstance<unknown, unknown[]>;
    let capture: jest.SpyInstance<unknown, unknown[]>;

    beforeEach(() => {
        evaluate.mockReset();
        jest.spyOn(RedisCommands.finalizeDelivery, 'execute').mockImplementation(evaluate);
        worker = new DispatchWorkerService(dispatch, {} as ActivityStoreService) as unknown as Internals;
        error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
        capture = jest.spyOn(apm, 'captureError').mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    it('reports a failed delivery once, as an error with its cause, and to APM', async () => {
        const cause = new Error('Request failed with status code 500');
        evaluate.mockResolvedValue(['rejected', JSON.stringify({ state: 'dispatching' })]);
        await worker.finish(record, 'rejected', { err: cause, status: 500, attempts: 4 });
        expect(error).toHaveBeenCalledTimes(1);
        expect(error.mock.calls[0][0]).toMatchObject({
            err: cause,
            'event.action': 'bot_delivery',
            'event.outcome': 'failure',
            'event.reason': 'rejected',
            'http.response.status_code': 500,
            obf: { conversation_id: 'conv-1', activity_id: 'conv-1|0000001', job_id: 'job-1', attempts: 4 }
        });
        expect(capture).toHaveBeenCalledTimes(1);
        expect(capture.mock.calls[0][0]).toBe(cause);
    });

    it('reports an activity that expired before it could be sent', async () => {
        evaluate.mockResolvedValue(['expired', JSON.stringify({ state: 'queued' })]);
        await worker.finish(record, 'expired', { detail: 'deadline passed before the activity could be sent' });
        expect(error.mock.calls[0][1]).toBe(
            'Bot delivery failed: expired (deadline passed before the activity could be sent)'
        );
        expect(capture).toHaveBeenCalledTimes(1);
    });

    it('stays quiet when a replayed record already finished', async () => {
        evaluate.mockResolvedValue(['rejected', JSON.stringify({ state: 'rejected' })]);
        await worker.finish(record, 'rejected');
        expect(error).not.toHaveBeenCalled();
        expect(capture).not.toHaveBeenCalled();
    });

    it('does not report an acknowledged delivery, even when a late duplicate asked for expiry', async () => {
        evaluate.mockResolvedValue(['acknowledged', JSON.stringify({ state: 'dispatching' })]);
        await worker.finish(record, 'expired');
        expect(error).not.toHaveBeenCalled();
        expect(capture).not.toHaveBeenCalled();
    });

    it('warns once per record while Redis is unavailable, then only at debug', async () => {
        const outage = new Error('Redis unavailable');
        const process = jest
            .spyOn(worker, 'process')
            .mockRejectedValueOnce(outage)
            .mockRejectedValueOnce(outage)
            .mockResolvedValueOnce(true);
        await expect(worker.deliver(record, () => true)).resolves.toBe(true);
        expect(process).toHaveBeenCalledTimes(3);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toMatchObject({ err: outage, obf: { conversation_id: 'conv-1' } });
        expect(debug).toHaveBeenCalledTimes(1);
        expect(error).not.toHaveBeenCalled();
    });
});
