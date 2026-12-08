/* Compatibility wrapper for the local test harness; production uses start-stack.cjs directly. */
const stack = require('./start-stack.cjs');
try {
    stack.launchStack({ local: true });
} catch (error) {
    stack.reportStartupFailure(error);
}
