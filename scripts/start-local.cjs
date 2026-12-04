/* Start all v2 roles from one checkout. Infrastructure and credentials come from env/.env.local. */
const { spawn } = require('node:child_process');
const path = require('node:path');
const apiPort = process.env.API_PORT || process.env.PORT || '1986';
const socketPort = process.env.SOCKET_PORT || '1992';
const common = {
    ...process.env,
    DIRECTLINE_HOST: process.env.DIRECTLINE_HOST || `http://127.0.0.1:${apiPort}`,
    DIRECTLINE_SOCKET_URL: process.env.DIRECTLINE_SOCKET_URL || `ws://127.0.0.1:${socketPort}`,
    SOCKET_PORT: socketPort
};
const roles = [
    ['main', apiPort],
    ['main-gateway', process.env.GATEWAY_HEALTH_PORT || '1987'],
    ['main-worker', process.env.WORKER_HEALTH_PORT || '1988']
];
const children = roles.map(([entry, port]) =>
    spawn(process.execPath, [path.resolve(__dirname, `../dist/src/${entry}.js`)], {
        env: { ...common, PORT: port },
        stdio: 'inherit',
        windowsHide: true
    })
);
let stopping = false;
function stop(code = 0) {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const timer = setTimeout(() => {
        for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 20000);
    timer.unref();
}
children.forEach(child => {
    child.on('error', error => {
        console.error(error.message);
        stop(1);
    });
    child.on('exit', (code, signal) => stop(code === null ? (signal ? 1 : 0) : code));
});
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
