import axios from 'axios';
import { isQueueBudgetTimeout } from './queue-budget-timeout';

/** Classify transport distress, not arbitrary application failures. */
export function isOperatorTransportFailure(error: unknown, timeout: number, configuredTimeout: number): boolean {
    if (!axios.isAxiosError(error) || isQueueBudgetTimeout(error, timeout, configuredTimeout)) return false;
    if (error.response) return [502, 504].includes(error.response.status);
    return [
        'ECONNRESET',
        'ECONNREFUSED',
        'ECONNABORTED',
        'ETIMEDOUT',
        'EPIPE',
        'EHOSTUNREACH',
        'ENETUNREACH',
        'EAI_AGAIN',
        'ENOTFOUND'
    ].includes(error.code || '');
}
