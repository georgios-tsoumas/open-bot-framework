import axios from 'axios';

/** A truncated end-to-end budget is not evidence that the bot exceeded its
 * configured HTTP service timeout. Delivery still fails; health learning skips it. */
export function isQueueBudgetTimeout(error: unknown, timeout: number, configuredTimeout: number): boolean {
    return (
        timeout < configuredTimeout &&
        axios.isAxiosError(error) &&
        !error.response &&
        ['ECONNABORTED', 'ETIMEDOUT'].includes(error.code || '')
    );
}
