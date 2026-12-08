'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { deviceLogin } = require('../lib/device');

/** Scripted transport: `script` is a list of poll statuses;
 * start always succeeds with a fixed code expiring in 60s. */
function fakeTransport(pollStatuses, opened) {
  let polls = 0;
  return {
    postJsonFn: async (base, route) => {
      if (route.endsWith('/start')) {
        return {
          status: 201,
          json: {
            userCode: 'ABCD-2345',
            deviceSecret: 'secret-0123456789',
            expiresAt: Date.now() + 60000,
            pollIntervalMs: 500,
          },
        };
      }
      const status = pollStatuses[Math.min(polls++, pollStatuses.length - 1)];
      if (status === 'approved') {
        return { status: 200, json: { status: 'approved', apiKey: 'rfx_TESTKEY0123456789', keyPrefix: 'rfx_TESTKE' } };
      }
      if (status === 'invalid') return { status: 404, json: { status: 'invalid' } };
      return { status: 200, json: { status } };
    },
    openBrowserFn: (url) => { opened.push(url); },
    sleepFn: async () => {},
  };
}

test('deviceLogin: pending,pending,approved resolves the key and opens /forge?code=', async () => {
  const opened = [];
  const r = await deviceLogin({ apiBase: 'https://example.test', ...fakeTransport(['pending', 'pending', 'approved'], opened) });
  assert.strictEqual(r.apiKey, 'rfx_TESTKEY0123456789');
  assert.strictEqual(opened.length, 1);
  assert.ok(opened[0].startsWith('https://example.test/forge?code=ABCD-2345'), opened[0]);
});

test('deviceLogin: denied throws an actionable error', async () => {
  await assert.rejects(
    () => deviceLogin({ apiBase: 'https://example.test', ...fakeTransport(['denied'], []) }),
    /denied/
  );
});

test('deviceLogin: key_limit tells the user to revoke a key', async () => {
  await assert.rejects(
    () => deviceLogin({ apiBase: 'https://example.test', ...fakeTransport(['key_limit'], []) }),
    /10 active API keys/
  );
});

test('deviceLogin: unknown secret (404) aborts immediately', async () => {
  await assert.rejects(
    () => deviceLogin({ apiBase: 'https://example.test', ...fakeTransport(['invalid'], []) }),
    /no longer valid/
  );
});

test('deviceLogin: start failure surfaces the server message', async () => {
  await assert.rejects(
    () => deviceLogin({
      apiBase: 'https://example.test',
      postJsonFn: async () => ({ status: 503, json: { error: 'ربط Forge غير مفعّل حالياً' } }),
      openBrowserFn: () => {},
      sleepFn: async () => {},
    }),
    /Could not start the login/
  );
});
