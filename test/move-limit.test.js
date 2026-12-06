const test = require('node:test');
const assert = require('node:assert');

// minimal browser for the core modules (no network)
const mem = {};
global.window = global.window || { fetch: async () => new Response('{}'), WebSocket: function () {}, addEventListener() {}, setTimeout, clearTimeout };
global.localStorage = global.localStorage || { getItem: (k) => mem[k] ?? null, setItem: (k, v) => (mem[k] = String(v)), removeItem: (k) => delete mem[k] };

const realWaitReject = require('../src/core/feed').waitReject; // kept before the stubs below

// v0.20.80, Gerry's log 2026-12-06: moving a LIMIT with a position open -> new one accepted then REJECTED (10004),
// old one cancelled anyway -> no LIMIT left. Now the reject is checked before cancelling the old one.
function setup(rejectWhen) {
  const { S } = require('../src/core/store');
  const orders = require('../src/core/orders');
  const feed = require('../src/core/feed');
  const sync = require('../src/core/sync');
  S.symbols.X = { tick: 0.1, step: 0.0001 };
  S.marks.X = { px: 45400 };
  S.state.A = { positions: [{ id: 'P1', symbol: 'X', side: 'long', qty: 0.0004, leverage: 20 }], orders: [{ id: 'OLD', symbol: 'X', side: 'long', price: 45356.1, qty: 0.0013 }] };
  const sent = [];
  let n = 0;
  orders.send = async (acc, o, label) => {
    const id = 'N' + ++n;
    sent.push({ path: o.path, body: o.body, label, id });
    return { orderId: id };
  };
  feed.waitReject = async (acc, t0, oid) => (rejectWhen(sent[sent.length - 1]) ? { code: 10004 } : null);
  sync.refreshAccount = async () => {};
  return { sent, entry: require('../src/core/entry') };
}

test('LIMIT move: no reject -> new first, then the old one cancelled', async () => {
  const { sent, entry } = setup(() => false);
  assert.strictEqual(await entry.moveLimit({ accountId: 'A', symbol: 'X', order: { id: 'OLD', side: 'long', price: 45356.1, qty: 0.0013 }, price: 45257.1 }), true);
  assert.deepStrictEqual(sent.map((s) => s.path), ['/v3/positions/append', '/v3/positions/cancel-order']);
  assert.strictEqual(sent[0].body.price, '45257.1');
});

test('LIMIT move: new refused while the old is pending -> old cancelled, new placed again', async () => {
  let k = 0;
  const { sent, entry } = setup((s) => s.path === '/v3/positions/append' && ++k === 1); // only the first new one refused
  assert.strictEqual(await entry.moveLimit({ accountId: 'A', symbol: 'X', order: { id: 'OLD', side: 'long', price: 45356.1, qty: 0.0013 }, price: 45257.1 }), true);
  assert.deepStrictEqual(sent.map((s) => s.path + ' ' + (s.body.price || s.body.orderId)), ['/v3/positions/append 45257.1', '/v3/positions/cancel-order OLD', '/v3/positions/append 45257.1']);
});

test('LIMIT move: refused twice -> the old one is put back, error says so', async () => {
  const { sent, entry } = setup((s) => s.path === '/v3/positions/append' && s.body.price === '45257.1');
  await assert.rejects(entry.moveLimit({ accountId: 'A', symbol: 'X', order: { id: 'OLD', side: 'long', price: 45356.1, qty: 0.0013 }, price: 45257.1 }), /old one is back at 45356.1/);
  assert.deepStrictEqual(sent.map((s) => s.path + ' ' + (s.body.price || s.body.orderId)), ['/v3/positions/append 45257.1', '/v3/positions/cancel-order OLD', '/v3/positions/append 45257.1', '/v3/positions/append 45356.1']);
});

test('feed.waitReject: a reject that arrives even before the HTTP answer is found, by order id', async () => {
  const feed = require('../src/core/feed');
  const t0 = Date.now();
  feed._onMessage(JSON.stringify({ channel: 'command_events', data: { account_id: 'Z', status: 'REJECTED', order_id: 'Q7', error_code: 10004, event_type: 'COMMAND_REJECTED' } }));
  const r = await realWaitReject('Z', t0, 'Q7', 300);
  assert.strictEqual(r && r.code, 10004);
  assert.strictEqual(await realWaitReject('Z', t0, 'OTHER', 200), null, 'another order id: not this one');
  assert.strictEqual(await realWaitReject('Y', t0, null, 200), null, 'another account: nothing');
});

test.after(() => setImmediate(() => process.exit(process.exitCode || 0))); // core modules leave timers running
