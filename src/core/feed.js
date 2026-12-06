// Vest private feed: LISTENING to the socket opened by the page. Never send(), never close, never read the URL.
// Channels used: account_state (positions, stop/target, balance), capital_account (failed account/limits), command_events.

const hooks = require('./hooks');
const store = require('./store');
const A = require('../domain/account');
const { missing } = require('../domain/shapes');
const log = require('../diag/log');

const FEED_FIELDS = ['account_id', 'account_seq', 'positions', 'final_balance'];
const { S } = store;
let current = null;
let onAccountsChanged = () => {};

function attach(ws) {
  const again = S.feed.attached > 0;
  current = ws;
  S.feed.attached++;
  S.feed.lastAt = Date.now();
  S.feed.open = ws.readyState === 1;
  const handlers = {
    open() {
      S.feed.open = true;
      store.changed();
    },
    message(e) {
      S.feed.lastAt = Date.now();
      S.feed.open = true;
      onMessage(e.data);
    },
    close() {
      S.feed.open = false;
      log.warn('Private feed closed');
      store.changed();
    },
  };
  // only the latest socket counts: an old one that Vest replaced is ignored
  for (const [type, fn] of Object.entries(handlers)) ws.addEventListener(type, (e) => ws === current && fn(e));
  log.info(again ? 'Private feed hooked again' : 'Private feed hooked');
  if (again) onAccountsChanged('feed re-hooked'); // whatever happened meanwhile: full re-read
  store.changed();
}

function onMessage(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('{')) return; // only JSON objects
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  if (!m || typeof m.channel !== 'string') return;
  log.noteShape('ws:' + m.channel, m);
  const d = m.data;
  if (!d || typeof d !== 'object') return;
  try {
    if (m.channel === 'account_state') onAccountState(d);
    else if (m.channel === 'capital_account') onCapitalAccount(d);
    else if (m.channel === 'command_events') onCommandEvent(d);
    else if (m.channel === 'notifications') onNotification(d);
  } catch (e) {
    log.error(`feed ${m.channel}: ${e.message}`);
  }
}

function onAccountState(d) {
  S.feed.stateAt = Date.now();
  S.feed.missing = missing(d, FEED_FIELDS);
  const id = d.account_id;
  if (!id || !S.accounts[id]) return; // account not active or not read yet
  const r = A.applyFeedState(S.state[id], d, Date.now());
  if (!r.applied) return;
  S.state[id] = r.state;
  store.changed();
}

function onCapitalAccount(d) {
  // [D] status 2 = limits updated (e.g. daily reset). Other values: not verified -> the list is re-read
  // instead of deducing that the account failed.
  log.info(`capital_account: status ${d.status}`);
  onAccountsChanged('capital_account');
}

let onReject = null; // (event) => void, set by main: the reject is said in the panel header too (v0.20.75)
// recent rejects (v0.20.80): Vest answers 200 to an order and REJECTS it a few ms later on command_events, sometimes even
// before the HTTP answer arrives. Kept 30 s so a caller can check "was the order I just sent rejected?"
const rejects = []; // { at, acc, oid, code, type }
function onCommandEvent(d) {
  if (String(d.status).toUpperCase() === 'REJECTED') {
    rejects.push({ at: Date.now(), acc: d.account_id, oid: d.order_id != null ? String(d.order_id) : null, code: d.error_code, type: d.event_type || '' });
    while (rejects.length && Date.now() - rejects[0].at > 30000) rejects.shift();
    log.warn(`Vest rejected an order after accepting it (code ${d.error_code ?? '?'}${d.event_type ? ', ' + d.event_type : ''})`);
    if (onReject) onReject(d);
  }
}

/**
 * Waits up to ms for a REJECTED of an order sent on accountId at or after t0: with orderId, only that order; without
 * (Vest gave no id), any reject of that account. Resolves the reject { code, type } or null.
 */
function waitReject(accountId, t0, orderId, ms = 1500) {
  const oid = orderId != null ? String(orderId) : null;
  const hit = () => rejects.find((r) => r.acc === accountId && r.at >= t0 - 50 && (!oid || !r.oid || r.oid === oid)) || null;
  return new Promise((resolve) => {
    const end = Date.now() + ms;
    const tick = () => {
      const r = hit();
      if (r || Date.now() >= end) return resolve(r);
      setTimeout(tick, 100);
    };
    tick();
  });
}

/**
 * v0.20.77 (Gerry's log 2026-12-06: no command_events at all, a post-only reduce vanished, while 'notifications' carried
 * orderIds): order notices are logged with their type / category / class and the NAMES of their params (no values), to
 * learn how Vest reports a dropped post-only. reject / fail: warning + header; cancel / expire: warning in the log only
 * (the tool's own cancels produce them too; a post-only dropped by Vest is said in the header by entry.watchGone).
 */
function onNotification(d) {
  const it = d.item || {};
  if (!(Array.isArray(d.orderIds) && d.orderIds.length) && !/order|trade|fill/i.test(`${it.type} ${it.category} ${it.class}`)) return;
  const acc = it.accountId && S.accounts[it.accountId];
  const keys = it.params && typeof it.params === 'object' ? Object.keys(it.params).sort().join(',') : '';
  const txt = `Vest notice${acc ? ' (' + acc.label + ')' : ''}: ${it.type || d.type || '?'} / ${it.category || '?'} / ${it.class || '?'}${keys ? ' [' + keys + ']' : ''}`;
  const k = `${it.type} ${it.class}`;
  if (/reject|fail/i.test(k)) {
    log.warn(txt);
    if (onReject) onReject({ account_id: it.accountId, notice: it.type });
  } else if (/cancel|expire/i.test(k)) log.warn(txt);
  else log.info(txt);
}

function start(onResync) {
  onAccountsChanged = onResync;
  hooks.setPrivateSocketHandler(attach);
}

module.exports = { start, waitReject, setOnReject: (fn) => (onReject = fn), _onMessage: onMessage }; // _onMessage: tests only
