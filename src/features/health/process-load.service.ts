import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { positiveInteger } from '../directline/socket-limits';

/** Process-local measurements; Kubernetes supplies pod CPU/memory limits separately. */
@Injectable()
export class ProcessLoadService implements OnModuleDestroy {
    readonly requestCapacity: number;
    private requests = 0;
    private previousCpu = process.cpuUsage();
    private previousTime = process.hrtime.bigint();
    private cpuCores = 0;
    private readonly timer: NodeJS.Timeout;

    constructor(config: ConfigService) {
        this.requestCapacity = positiveInteger(config, 'API_INFLIGHT_CAPACITY', 512);
        this.timer = setInterval(() => {
            const now = process.hrtime.bigint();
            const cpu = process.cpuUsage();
            const elapsedUs = Number(now - this.previousTime) / 1000;
            this.cpuCores = (cpu.user - this.previousCpu.user + cpu.system - this.previousCpu.system) / elapsedUs;
            this.previousCpu = cpu;
            this.previousTime = now;
        }, 1000);
        this.timer.unref();
    }

    beginRequest() {
        this.requests++;
        let finished = false;
        return () => {
            if (!finished) this.requests--;
            finished = true;
        };
    }

    snapshot() {
        return {
            requestsInFlight: this.requests,
            requestCapacity: this.requestCapacity,
            rssBytes: process.memoryUsage().rss,
            cpuCores: this.cpuCores,
            uptimeSeconds: process.uptime()
        };
    }

    onModuleDestroy() {
        clearInterval(this.timer);
    }
}
