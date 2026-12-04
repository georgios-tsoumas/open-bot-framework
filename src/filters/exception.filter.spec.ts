import { ArgumentsHost } from '@nestjs/common';
import { BotDeliveryException } from '../features/dispatch/bot-delivery.exception';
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
