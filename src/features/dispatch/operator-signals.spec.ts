import { isOperatorTransportFailure } from './operator-signals';

it.each([502, 504])('classifies gateway %s as immediate transport distress', status => {
    expect(isOperatorTransportFailure({ isAxiosError: true, response: { status } }, 5000, 5000)).toBe(true);
});
it.each([400, 401, 429, 500, 503])('keeps status %s out of the transport controller', status => {
    expect(isOperatorTransportFailure({ isAxiosError: true, response: { status } }, 5000, 5000)).toBe(false);
});
it.each(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND'])(
    'classifies %s without a response as distress',
    code => {
        expect(isOperatorTransportFailure({ isAxiosError: true, code }, 5000, 5000)).toBe(true);
    }
);
it('does not punish the bot for an almost-expired queue budget', () => {
    expect(isOperatorTransportFailure({ isAxiosError: true, code: 'ECONNABORTED' }, 20, 5000)).toBe(false);
    expect(isOperatorTransportFailure(new Error('local bookkeeping'), 5000, 5000)).toBe(false);
});
