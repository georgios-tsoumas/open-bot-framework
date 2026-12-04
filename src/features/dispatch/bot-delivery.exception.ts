import { HttpException, HttpStatus } from '@nestjs/common';

/** Direct Line's send-activity error envelope, preserved by the HTTP exception filter. */
export class BotDeliveryException extends HttpException {
    constructor() {
        super(
            { error: { code: 'BotError', message: 'Failed to send activity: bot returned an error' } },
            HttpStatus.BAD_GATEWAY
        );
    }
}
