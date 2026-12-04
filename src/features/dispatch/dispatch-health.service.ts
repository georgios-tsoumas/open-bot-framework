import { Injectable } from '@nestjs/common';

@Injectable()
export class DispatchHealthService {
    producer = false;
    consumer?: boolean;
    ready() {
        return this.producer && this.consumer !== false;
    }
}
