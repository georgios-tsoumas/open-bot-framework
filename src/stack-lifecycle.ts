import { INestApplication, Logger } from '@nestjs/common';
import { DrainStateService } from './features/health/drain-state.service';

/** Private parent/child IPC: stop admission before terminating the processes. */
export function attachStackLifecycle(app: INestApplication, onDrain?: () => void) {
    if (process.env.OBF_SUPERVISED !== '1') return;
    process.on('message', (message: unknown) => {
        if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'obf:drain') {
            app.get(DrainStateService).start();
            onDrain?.();
        }
    });
    process.once('disconnect', () => {
        // The supervisor is gone, so nobody will drain or restart this role: stop instead of running orphaned.
        new Logger('StackLifecycle').error({ 'event.action': 'supervisor_lost' }, 'Supervisor disconnected; exiting');
        void app.close().finally(() => process.exit(1));
    });
}
