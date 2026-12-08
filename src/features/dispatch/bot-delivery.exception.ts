import { HttpException, HttpStatus } from '@nestjs/common';

/** Why the API could not confirm delivery to the bot. Logged and reported to APM, never sent to the client. */
export type BotDeliveryFailure =
    | 'rejected'
    | 'uncertain'
    | 'expired'
    | 'ack_timeout'
    | 'receipt_store_unavailable'
    | 'shutdown'
    | 'inline_post_failed'
    | 'unknown';

/** Direct Line's send-activity error envelope, preserved by the HTTP exception filter. */
export class BotDeliveryException extends HttpException {
    constructor(
        readonly reason: BotDeliveryFailure = 'unknown',
        cause?: unknown
    ) {
        super(
            { error: { code: 'BotError', message: 'Failed to send activity: bot returned an error' } },
            HttpStatus.BAD_GATEWAY,
            { cause }
        );
    }
}
