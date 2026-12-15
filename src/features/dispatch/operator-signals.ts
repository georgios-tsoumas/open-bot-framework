import axios from 'axios';
import { isQueueBudgetTimeout } from './queue-budget-timeout';

export function countsTowardFuse(error: unknown, timeout: number, configuredTimeout: number): boolean {
    if (!axios.isAxiosError(error) || isQueueBudgetTimeout(error, timeout, configuredTimeout)) return false;
    if (error.response) return error.response.status === 502;
    return ['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT'].includes(error.code ?? '');
}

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
