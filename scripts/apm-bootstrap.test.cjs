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

// Every role must start the agent before it loads anything else, or http, fastify, ioredis,
// kafkajs and axios are required uninstrumented and that role reports nothing.
function checkEntrypoint(entry, configured) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('ELASTIC_APM_')),
  );
  Object.assign(env, {
    ELASTIC_APM_DISABLE_SEND: 'true',
    ELASTIC_APM_CLOUD_PROVIDER: 'none',
    ELASTIC_APM_METRICS_INTERVAL: '0s',
    ELASTIC_APM_LOG_LEVEL: 'off',
  });
  if (configured) env.ELASTIC_APM_SERVER_URL = 'http://127.0.0.1:1';
  const result = spawnSync(process.execPath, ['-e', `
    const Module = require('node:module');
    const path = require('node:path');
    const apm = require('elastic-apm-node');
    const entry = path.resolve('dist/src/${entry}.js');
    const load = Module._load;
    let first = true;
    Module._load = function (request, parent) {
      if (parent && parent.filename === entry) {
        if (first && request !== './apm') {
          console.error('first require is ' + request);
          process.exit(3);
        }
        if (!first) {
          // The first module after the bootstrap: stop here, before the application starts.
          const state = {
            started: Boolean(apm.isStarted()),
            serviceName: apm.isStarted() ? apm.getServiceName() : null,
            ignored: apm.isStarted() ? apm._conf.transactionIgnoreUrls : null,
          };
          console.log(JSON.stringify(state));
          process.exit(0);
        }
        first = false;
      }
      return load.apply(this, arguments);
    };
    require(entry);
    process.exit(4);
  `], { cwd, env, encoding: 'utf8', timeout: 15000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout.trim().split('\n').pop());
}

for (const entry of ['main', 'main-gateway', 'main-worker']) {
  test(`${entry} starts the agent before any other module when configured`, () => {
    assert.deepEqual(checkEntrypoint(entry, true), {
      started: true,
      serviceName: 'open-bot-framework',
      ignored: ['/health*'],
    });
  });

  test(`${entry} leaves the agent off without a server URL`, () => {
    assert.equal(checkEntrypoint(entry, false).started, false);
  });
}

test('ELASTIC_APM_ACTIVE=false disables the agent even with a server URL', () => {
  const env = {
    ...process.env,
    ELASTIC_APM_SERVER_URL: 'http://127.0.0.1:1',
    ELASTIC_APM_ACTIVE: 'false',
    ELASTIC_APM_LOG_LEVEL: 'off',
  };
  // An inactive agent still reports isStarted(); what matters is that it records nothing.
  const result = spawnSync(process.execPath, ['-e', `
    const apm = require('elastic-apm-node');
    require('./dist/src/apm.js');
    apm.startTransaction('probe');
    process.exit(apm.currentTransaction ? 1 : 0);
  `], { cwd, env, encoding: 'utf8', timeout: 15000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
