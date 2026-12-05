const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');

const cwd = path.resolve(__dirname, '..');

function checkBootstrap(configured, alreadyStarted = false) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('ELASTIC_APM_')),
  );
  Object.assign(env, {
    ELASTIC_APM_SERVICE_NAME: 'obf-bootstrap-regression',
    ELASTIC_APM_DISABLE_SEND: 'true',
    ELASTIC_APM_CLOUD_PROVIDER: 'none',
    ELASTIC_APM_METRICS_INTERVAL: '0s',
    ELASTIC_APM_LOG_LEVEL: 'off',
  });
  if (configured) env.ELASTIC_APM_SERVER_URL = 'http://127.0.0.1:1';
  const result = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const apm = require('elastic-apm-node');
    if (${alreadyStarted}) {
      apm.start();
      apm.start = () => { throw new Error('Agent must not start twice'); };
    }
    require('./dist/src/apm.js');
    assert.equal(Boolean(apm.isStarted()), ${configured});
    apm.destroy().then(() => process.exit(0), error => {
      console.error(error);
      process.exit(1);
    });
  `], { cwd, env, encoding: 'utf8', timeout: 15000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test('compiled APM bootstrap stays inactive without a server URL', () => {
  checkBootstrap(false);
});

test('compiled APM bootstrap starts the real agent when configured', () => {
  checkBootstrap(true);
});

test('compiled APM bootstrap preserves an already-started agent', () => {
  checkBootstrap(true, true);
});
