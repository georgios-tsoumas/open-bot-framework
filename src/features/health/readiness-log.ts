import { Logger } from '@nestjs/common';

/**
 * Logs readiness changes instead of every probe: `warn` when a check that was healthy goes down,
 * `info` when it recovers. Without it a pod turns NotReady with no record of which dependency failed.
 */
export class ReadinessLog {
    private readonly logger = new Logger('Readiness');
    private readonly last = new Map<string, boolean>();
    private readonly reported = new Set<string>();

    record(checks: Record<string, string | boolean>) {
        for (const [check, result] of Object.entries(checks)) {
            const ok = result === 'ok' || result === true;
            const before = this.last.get(check);
            this.last.set(check, ok);
            if (before === true && !ok) {
                this.reported.add(check);
                this.logger.warn(
                    { 'event.action': 'readiness_changed', obf: { check } },
                    `Readiness check down: ${check}`
                );
            } else if (ok && this.reported.delete(check)) {
                this.logger.log(
                    { 'event.action': 'readiness_changed', obf: { check } },
                    `Readiness check recovered: ${check}`
                );
            }
        }
    }
}
