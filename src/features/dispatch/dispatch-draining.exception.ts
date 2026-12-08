import { ServiceUnavailableException } from '@nestjs/common';

/** A send refused because this pod is draining or shutting down. Expected on every deploy; the client retries elsewhere. */
export class DispatchDrainingException extends ServiceUnavailableException {
    constructor() {
        super('Bot dispatch is draining');
    }
}
