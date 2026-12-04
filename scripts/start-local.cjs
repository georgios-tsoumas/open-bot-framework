/* Compatibility wrapper for the local test harness; production uses start-stack.cjs directly. */
try {
    require('./start-stack.cjs').launchStack({ local: true });
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
