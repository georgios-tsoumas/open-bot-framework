import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { FastifyRequest, FastifyReply } from 'fastify';
import apm from '../apm';
import { BotDeliveryException } from '../features/dispatch/bot-delivery.exception';
import { DispatchDrainingException } from '../features/dispatch/dispatch-draining.exception';
import { redactUrl } from '../logging';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
    private logger = new Logger(AllExceptionsFilter.name);

    catch(exception: unknown, host: ArgumentsHost) {
        const ctx = host.switchToHttp();
        const request = ctx.getRequest<FastifyRequest>();
        const response = ctx.getResponse<FastifyReply>();

        if (exception instanceof BotDeliveryException) {
            this.report(exception, request, exception.getStatus(), `Bot delivery failed: ${exception.reason}`, {
                'event.action': 'bot_delivery',
                'event.outcome': 'failure',
                'event.reason': exception.reason
            });
            response.status(exception.getStatus()).send(exception.getResponse());
            return;
        }

        const isHttpException = exception instanceof HttpException;
        const status = isHttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
        const message = isHttpException ? exception.message : String(exception);
        const description = isHttpException ? exception.getResponse() : '';

        if (status >= HttpStatus.INTERNAL_SERVER_ERROR.valueOf()) {
            this.report(exception, request, status, `${message}. ${JSON.stringify(description)}`);
        } else {
            this.logger.verbose(`${message}. ${JSON.stringify(description)}`);
        }

        response.status(status).send({
            statusCode: status,
            timestamp: new Date().toISOString(),
            message,
            path: request.url,
            description
        });
    }

    /**
     * Log a 5xx once and report it to APM. A 503 from a draining pod is expected on every deploy
     * and is info. A 503 thrown on purpose to shed load (no underlying cause) is a warning: a message
     * was refused, but the client can retry. Every other 5xx is an error.
     */
    private report(
        exception: unknown,
        request: FastifyRequest,
        status: number,
        message: string,
        fields: Record<string, unknown> = {}
    ) {
        // Prefer the underlying failure (Redis, Kafka, storage, the bot) over the HTTP wrapper.
        const cause = exception instanceof HttpException ? exception.cause : undefined;
        const err = cause ?? exception;
        const record = {
            ...(err instanceof Error ? { err } : {}),
            'http.request.method': request.method,
            'http.response.status_code': status,
            ...(request.url ? { 'url.path': redactUrl(request.url) } : {}),
            ...fields
        };
        const shedding = status === HttpStatus.SERVICE_UNAVAILABLE.valueOf() && cause === undefined;
        if (exception instanceof DispatchDrainingException) this.logger.log(record, message);
        else if (shedding) this.logger.warn(record, message);
        else this.logger.error(record, message);
        apm.captureError(err instanceof Error ? err : new Error(message), {
            custom: { ...fields, 'http.response.status_code': status }
        });
    }
}
