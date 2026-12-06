const test = require('node:test');
const assert = require('node:assert');

// minimal browser for the core modules (no network: fetch answers {})
const mem = {};
global.window = global.window || { fetch: async () => new Response('{}'), WebSocket: function () {}, addEventListener() {}, setTimeout, clearTimeout };
global.localStorage = global.localStorage || { getItem: (k) => mem[k] ?? null, setItem: (k, v) => (mem[k] = String(v)), removeItem: (k) => delete mem[k] };

test('v0.20.73: multiplier up to 9999, Max loss as % of the drawdown left at the start of the day', () => {
  let copier, store;
  store = require('../src/core/store');
  copier = require('../src/core/copier');
  copier.setMult('F', { x: '1000', on: true });
  assert.strictEqual(copier.multOf('F'), 1000);
  copier.setMult('F', { x: '10000' });
  assert.ok(!(copier.multOf('F') > 0), 'above 9999 refused');
  assert.throws(() => copier.setLimit('F', 'lossPct', '150'));
  copier.setLimit('F', 'lossPct', '25');
  store.S.accounts.F = { label: 'F' };
  const vals = { dayPnl: -99 };
  const orig = store.values;
  store.values = (id) => (id === 'F' ? vals : orig(id));
  copier.setRoom(() => NaN, () => 301); // 301 left now + 99 lost today = 400 this morning; 25 % = 100
  assert.strictEqual(copier._limitWhy('F', 'X', 'open'), null);
  vals.dayPnl = -100; // 300 left now
  copier.setRoom(() => NaN, () => 300);
  assert.match(copier._limitWhy('F', 'X', 'open'), /max loss reached/);
  assert.strictEqual(copier._limitWhy('F', 'X', 'reduce'), null, 'exits always copied');
  store.values = orig;
});
test.after(() => setImmediate(() => process.exit(process.exitCode || 0))); // core modules leave timers running
