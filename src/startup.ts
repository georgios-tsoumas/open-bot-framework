import apm from './apm';
import { createLogger } from './logging';

/**
 * Run a role's bootstrap. A failed start is one ECS `fatal` line plus an APM error, then exit 1,
 * so the supervisor (or Kubernetes) restarts the process and the cause is searchable in Kibana.
 */
export function start(role: 'api' | 'gateway' | 'worker', bootstrap: () => Promise<void>): void {
    bootstrap().catch((err: unknown) => {
        let exiting = false;
        const exit = () => {
            if (exiting) return;
            exiting = true;
            process.exit(1);
        };
        // Never hang on an unreachable APM server.
        setTimeout(exit, 3000).unref();
        // A failed start is always reported, even with LOG_LEVEL=silent or an invalid LOG_LEVEL.
        createLogger({ ...process.env, LOG_LEVEL: 'fatal' }).fatal(
            { err, 'event.action': 'startup_failed' },
            `OBF ${role} failed to start`
        );
        if (!apm.isStarted()) return exit();
        apm.captureError(err instanceof Error ? err : new Error(String(err)), { handled: false }, () =>
            apm.flush(exit)
        );
    });
}
