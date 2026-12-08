import { ArgumentsHost, HttpException, Logger, ServiceUnavailableException } from '@nestjs/common';
import apm from '../apm';
import { BotDeliveryException } from '../features/dispatch/bot-delivery.exception';
import { DispatchDrainingException } from '../features/dispatch/dispatch-draining.exception';
import { AllExceptionsFilter } from './exception.filter';

it('preserves the Direct Line BotError body in the production exception filter', () => {
    const reply = { status: jest.fn().mockReturnThis(), send: jest.fn() };
    const host = { switchToHttp: () => ({ getRequest: () => ({}), getResponse: () => reply }) };
    new AllExceptionsFilter().catch(new BotDeliveryException(), host as unknown as ArgumentsHost);
    expect(reply.status).toHaveBeenCalledWith(502);
    expect(reply.send).toHaveBeenCalledWith({
        error: { code: 'BotError', message: 'Failed to send activity: bot returned an error' }
    });
});

describe('5xx reporting', () => {
    const reply = { status: jest.fn().mockReturnThis(), send: jest.fn() };
    const request = { method: 'POST', url: '/v3/directline/conversations/c1/activities?t=SECRET' };
    const host = {
        switchToHttp: () => ({ getRequest: () => request, getResponse: () => reply })
    } as unknown as ArgumentsHost;
    let error: jest.SpyInstance<unknown, unknown[]>;
    let warn: jest.SpyInstance<unknown, unknown[]>;
    let info: jest.SpyInstance<unknown, unknown[]>;
    let verbose: jest.SpyInstance<unknown, unknown[]>;
    let capture: jest.SpyInstance<unknown, unknown[]>;

    beforeEach(() => {
        error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        info = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
        verbose = jest.spyOn(Logger.prototype, 'verbose').mockImplementation(() => undefined);
        capture = jest.spyOn(apm, 'captureError').mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    it('logs a bot delivery 502 as an error with its reason and reports it to APM', () => {
        new AllExceptionsFilter().catch(new BotDeliveryException('ack_timeout'), host);
        expect(error).toHaveBeenCalledTimes(1);
        expect(error.mock.calls[0][0]).toMatchObject({
            'event.action': 'bot_delivery',
            'event.outcome': 'failure',
            'event.reason': 'ack_timeout',
            'http.response.status_code': 502,
            'url.path': '/v3/directline/conversations/c1/activities?t=[REDACTED]'
        });
        expect(capture).toHaveBeenCalledTimes(1);
    });

    it('logs the underlying cause of a 500 and reports that cause to APM', () => {
        const cause = new Error('S3 unreachable');
        new AllExceptionsFilter().catch(new HttpException('Could not upload', 500, { cause }), host);
        expect(error.mock.calls[0][0]).toMatchObject({ err: cause, 'http.response.status_code': 500 });
        expect(capture.mock.calls[0][0]).toBe(cause);
    });

    it('treats an unknown exception as a 500 error', () => {
        const failure = new Error('unexpected');
        new AllExceptionsFilter().catch(failure, host);
        expect(error.mock.calls[0][0]).toMatchObject({ err: failure });
        expect(capture.mock.calls[0][0]).toBe(failure);
        expect(reply.status).toHaveBeenCalledWith(500);
    });

    it('warns on a load-shedding 503 but still reports it to APM', () => {
        new AllExceptionsFilter().catch(new ServiceUnavailableException('Bot dispatch at capacity'), host);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(error).not.toHaveBeenCalled();
        expect(capture).toHaveBeenCalledTimes(1);
    });

    it('logs a 503 from a draining pod at info and still reports it to APM', () => {
        new AllExceptionsFilter().catch(new DispatchDrainingException(), host);
        expect(info).toHaveBeenCalledTimes(1);
        expect(info.mock.calls[0][0]).toMatchObject({ 'http.response.status_code': 503 });
        expect(warn).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
        expect(capture).toHaveBeenCalledTimes(1);
        expect(reply.status).toHaveBeenCalledWith(503);
    });

    it('logs a 503 caused by an infrastructure failure as an error', () => {
        const cause = new Error('Kafka unavailable');
        new AllExceptionsFilter().catch(
            new ServiceUnavailableException('Enqueue outcome unavailable', { cause }),
            host
        );
        expect(error).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalled();
        expect(capture.mock.calls[0][0]).toBe(cause);
    });

    it('keeps client errors at verbose and out of APM', () => {
        new AllExceptionsFilter().catch(new HttpException('Too many requests', 429), host);
        expect(verbose).toHaveBeenCalledTimes(1);
        expect(error).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
        expect(capture).not.toHaveBeenCalled();
    });
});
