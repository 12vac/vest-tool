const test = require('node:test');
const assert = require('node:assert/strict');

// v0.20.74: account tokens renewed in the background before expiry; a user token rotated by Vest (401) does not leave an
// order without an account token.
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims) => `${b64({ alg: 'none' })}.${b64(claims)}.x`;
const now = Date.now();
const U1 = jwt({ userId: 'u', exp: Math.floor(now / 1000) + 3600 });
const U2 = jwt({ userId: 'u', exp: Math.floor(now / 1000) + 7200 });
let valid = U1;
const mints = [];
global.window = {
  fetch: async (url, init) => {
    const auth = (init.headers && (init.headers.Authorization || init.headers.authorization)) || '';
    if (new URL(url).pathname === '/v3/auth/account-token') {
      mints.push(auth.slice(7));
      if (auth !== 'Bearer ' + valid) return new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } });
      const body = { apiKey: jwt({ accountId: 'A', canTrade: true, exp: Math.floor(Date.now() / 1000) + 1800 }), accessExpiresAtMs: Date.now() + 1800000 };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  },
  WebSocket: function () {},
};
const session = require('../src/core/session');

test('v0.20.74: background renewal survives a user token rotation; orders keep the old valid token meanwhile', async () => {
  session._test.offer(U1, 0, 'test');
  const t1 = await session.accountToken('A');
  assert.equal(mints.length, 1);
  // 3 minutes left on a 30-minute token: due for the background renewal
  const c = session._test.tokens.get('A');
  c.exp = Date.now() + 180000;
  c.at = Date.now() - 27 * 60000;
  valid = U2; // Vest rotated the user token: U1 now gets 401
  session._test.warm();
  // an order meanwhile: the old token is still valid for 3 min, no wait, no mint
  assert.equal((await session.accountToken('A')).token, t1.token);
  // the page hands over the new user token 2 s later (the order path would have given up after 8 s; the background waits 30 s)
  setTimeout(() => session._test.offer(U2, 0, 'test'), 2000);
  await new Promise((r) => setTimeout(r, 2600));
  const t2 = session._test.tokens.get('A');
  assert.ok(t2.exp > Date.now() + 1700000, 'renewed in the background');
  assert.equal(mints.at(-1), U2);
});
test.after(() => setImmediate(() => process.exit(process.exitCode || 0))); // session leaves timers running
