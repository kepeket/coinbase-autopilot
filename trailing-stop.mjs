#!/usr/bin/env node
/**
 * trailing-stop.mjs — a ratcheting trailing stop-limit follower for Coinbase Advanced Trade (spot).
 *
 * Why this exists: Coinbase has no native trailing stop order. The order `type` options are
 * market / limit / stop_limit / bracket / twap / scaled (plus attached exits) — all fixed prices.
 * The CLI's `--until` predicate is stateless (no rolling high-water-mark field), so it can only
 * express fixed-level triggers, not "X% below the highest price since arming".
 *
 * Design: the native `stop_limit` order is DUPLICATE-SAFE and rests server-side, so it is the
 * durable stop. This process only RATCHETS it upward as the price makes new highs:
 *   - track a high-water mark (HWM) from live best bid/ask
 *   - target stop  = HWM * (1 - trail)
 *   - target limit = target stop - limitGap
 *   - when target stop rises at least `minStep` above the resting stop:
 *       cancel the old stop_limit (after confirming it is still OPEN), create a new one at the
 *       higher level, verify it is OPEN, persist state.
 * If this process dies, the last native stop order stays in place on Coinbase.
 *
 * Dry-run by default. Pass --live to actually cancel/create orders.
 *
 * Usage:
 *   node trailing-stop.mjs --once                 # snapshot: show current state & decision, no orders
 *   node trailing-stop.mjs --once --live          # reconcile once (may move the stop)
 *   node trailing-stop.mjs --live                 # run continuously (poll loop)
 *   node trailing-stop.mjs --live --source watch  # use `coinbase products ticker --watch` stream
 *   node trailing-stop.mjs --help
 *
 * Key flags:
 *   --product HOME-USDC      pair to manage
 *   --size 5752              base size to sell (default: adopt open stop order size / available balance)
 *   --trail 0.08             trail fraction below HWM (accepts 8% too)
 *   --limit-gap 0.0008       limit = stop - gap (absolute price units)
 *   --min-step 0.0001        only move stop up if target >= current + minStep
 *   --min-interval-ms 30000  throttle between order moves
 *   --poll-ms 5000           poll cadence (poll source)
 *   --reconcile-ms 60000     how often to re-check the resting order status
 *   --price-field mid|bid|ask  which quote to drive the HWM (poll source, default mid)
 *   --state-file .trailing-stop-state.json
 *   --live                   actually cancel/create orders (otherwise dry-run)
 *   --once                   one snapshot pass then exit
 *   --source poll|watch      market data source (default poll — best-bid-ask for the exact pair)
 */

import { spawnSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';

const DEFAULTS = {
  product: 'HOME-USDC',
  trail: 0.08,
  limitGap: 0.0008,
  minStep: 0.0001,
  minIntervalMs: 30000,
  pollMs: 5000,
  reconcileMs: 60000,
  source: 'poll',
  priceField: 'mid',
  stateFile: '.trailing-stop-state.json',
  live: false,
  once: false,
  size: undefined,
};

function parseArgs(argv) {
  const cfg = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    let key = a.slice(2);
    let val;
    const eq = key.indexOf('=');
    if (eq >= 0) { val = key.slice(eq + 1); key = key.slice(0, eq); }
    const next = () => {
      if (val !== undefined) return val;
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error(`--${key} needs a value`);
      return argv[++i];
    };
    const num = (v) => {
      let n = Number(v);
      if (typeof v === 'string' && v.endsWith('%')) n = Number(v.slice(0, -1)) / 100;
      if (!Number.isFinite(n)) throw new Error(`--${key}: not a number: ${v}`);
      return n;
    };
    switch (key) {
      case 'product': cfg.product = next(); break;
      case 'size': cfg.size = num(next()); break;
      case 'trail': cfg.trail = num(next()); break;
      case 'limit-gap': cfg.limitGap = num(next()); break;
      case 'min-step': cfg.minStep = num(next()); break;
      case 'min-interval-ms': cfg.minIntervalMs = num(next()); break;
      case 'poll-ms': cfg.pollMs = num(next()); break;
      case 'reconcile-ms': cfg.reconcileMs = num(next()); break;
      case 'price-field': cfg.priceField = next(); break;
      case 'state-file': cfg.stateFile = next(); break;
      case 'source': cfg.source = next(); break;
      case 'live': cfg.live = true; break;
      case 'once': cfg.once = true; break;
      case 'dry-run': cfg.live = false; break;
      case 'help': cfg.help = true; break;
      default: throw new Error(`unknown flag --${key}`);
    }
  }
  return cfg;
}

const HELP = `trailing-stop.mjs — ratcheting trailing stop-limit follower (dry-run by default)

  --product HOME-USDC        pair to manage
  --size 5752                base size to sell (default: adopt open stop / available balance)
  --trail 0.08               trail fraction below high-water mark (or 8%)
  --limit-gap 0.0008         limit = stop - gap (absolute price units)
  --min-step 0.0001          only move stop up if target >= current + minStep
  --min-interval-ms 30000    minimum time between order moves
  --poll-ms 5000             poll cadence (source=poll)
  --reconcile-ms 60000       re-check resting order status interval
  --price-field mid|bid|ask  quote used for HWM (default mid, poll source)
  --source poll|watch        data source (default poll)
  --state-file <path>        persisted state (default .trailing-stop-state.json)
  --live                     actually cancel/create orders (omit = dry-run)
  --once                     single snapshot/reconcile pass then exit
  --help                     this text

Safety: dry-run unless --live. Cancel is confirmed (orders get) before a replacement is created;
if the replacement create fails the process halts and exits non-zero — re-arm manually.`;

let cfg;
try { cfg = parseArgs(process.argv.slice(2)); if (cfg.help) { console.log(HELP); process.exit(0); } }
catch (e) { console.error(e.message); process.exit(2); }

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

// ---------- coinbase CLI helpers ----------

function sh(args) {
  const r = spawnSync('coinbase', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw new Error(`spawn coinbase failed: ${r.error.message}`);
  if (r.status !== 0) {
    const msg = ((r.stderr || '') + (r.stdout || '')).trim();
    throw new Error(`coinbase ${args.slice(0, 3).join(' ')} … exited ${r.status}: ${msg.slice(0, 400)}`);
  }
  const out = (r.stdout || '').trim();
  try { return JSON.parse(out); } catch { return out; }
}

const decimalsOf = (s) => { const i = String(s).indexOf('.'); return i < 0 ? 0 : String(s).length - i - 1; };
const roundInc = (v, incStr) => {
  const inc = Number(incStr);
  const d = decimalsOf(incStr);
  return Number((Math.round(v / inc) * inc).toFixed(d));
};
const fmt = (v, incStr) => roundInc(v, incStr).toFixed(decimalsOf(incStr));

// ---------- state ----------

function loadState() {
  if (!existsSync(cfg.stateFile)) return null;
  try { return JSON.parse(readFileSync(cfg.stateFile, 'utf8')); }
  catch { log(`warning: could not parse ${cfg.stateFile}, ignoring`); return null; }
}
function saveState(s) {
  if (!cfg.live) return; // never persist simulated moves in dry-run
  writeFileSync(cfg.stateFile, JSON.stringify(s, null, 2));
}

// ---------- market data ----------

function quote() {
  const r = sh(['products', 'best-bid-ask', `product_ids==${cfg.product}`]);
  const pb = r?.pricebooks?.[0];
  const b = pb?.bids?.[0]?.price, a = pb?.asks?.[0]?.price;
  if (!b || !a) throw new Error(`no book for ${cfg.product}`);
  const bid = Number(b), ask = Number(a);
  return { bid, ask, mid: (bid + ask) / 2, time: pb.time };
}

// ---------- coinbase order helpers ----------

function extractActive(o) {
  const c = o?.order_configuration?.stop_limit_stop_limit_gtc;
  if (!c) return null;
  const dir = String(c.stop_direction || '');
  if (!dir.includes('DOWN')) {
    log(`warning: open stop ${o.order_id} direction is ${dir} (expected STOP_DOWN)`);
  }
  return {
    orderId: o.order_id,
    stopPrice: Number(c.stop_price),
    limitPrice: Number(c.limit_price),
    size: Number(c.base_size),
    direction: dir,
    status: o.status,
  };
}

function listOpenStops() {
  const r = sh(['orders', 'list', 'status==OPEN']);
  const orders = Array.isArray(r?.orders) ? r.orders : [];
  return orders
    .filter((o) => o.product_id === cfg.product && o.order_type === 'STOP_LIMIT')
    .map(extractActive)
    .filter(Boolean);
}

function getOrder(id) { return sh(['orders', 'get', id]); }
function isCanceled(status) { const s = String(status || '').toUpperCase(); return s.startsWith('CANCEL') || s === 'EXPIRED'; }
function isFilled(status) { const s = String(status || '').toUpperCase(); return s === 'FILLED' || s === 'DONE'; }

// ---------- global runtime state ----------

let ST = null;        // persisted state { product, size, hwm, active, updatedAt }
let PRICE_INC = null;
let BASE_INC = null;
let lastMoveAt = 0;
let stopped = false;

function halt(msg, code = 3) {
  log('HALT:', msg);
  if (ST && cfg.live) { try { saveState(ST); } catch {} }
  stopped = true;
  process.exit(code);
}

// ---------- core logic ----------

function init() {
  const prod = sh(['products', 'get', cfg.product]);
  PRICE_INC = prod.price_increment;  // e.g. "0.0000001"
  BASE_INC = prod.base_increment;    // e.g. "1"
  log(`product ${cfg.product} price_increment=${PRICE_INC} base_increment=${BASE_INC}`);

  const q = quote();
  const initialPrice = cfg.priceField === 'bid' ? q.bid : cfg.priceField === 'ask' ? q.ask : q.mid;
  log(`book bid=${q.bid} ask=${q.ask} mid=${q.mid}`);

  const stops = listOpenStops();
  if (stops.length > 1) {
    halt(`found ${stops.length} open STOP_LIMIT orders on ${cfg.product}; refusing to auto-manage. IDs: ${stops.map(s => s.orderId).join(', ')}`, 2);
  }
  let active = stops[0] || null;

  let prev = loadState();
  if (prev && prev.product !== cfg.product) { log(`state file is for ${prev.product}; ignoring`); prev = null; }

  // size resolution: --size > open order > available balance
  let size = cfg.size;
  if (active) {
    if (size === undefined) size = active.size;
    else if (size !== active.size) {
      log(`note: --size ${size} differs from resting stop size ${active.size}; using ${size} only for new orders`);
    }
  }
  if (size === undefined) {
    const bal = sh(['balance']);
    const base = cfg.product.split('-')[0];
    const acct = (bal?.accounts || []).find(a => a.currency === base);
    if (!acct) halt(`no ${base} balance found and no --size given`, 2);
    const avail = Number(acct.available_balance?.value || 0);
    size = roundInc(Math.floor(avail / Number(BASE_INC)) * Number(BASE_INC), BASE_INC);
    if (!(size > 0)) halt(`no available ${base} balance for a new stop`, 2);
  }
  if (!Number.isFinite(Number(size)) || Number(size) <= 0) halt(`invalid size ${size}`, 2);
  size = Number(size);

  // high-water mark: take the max of prior HWM, current quote, and the HWM implied by the resting stop
  let hwm = Number(prev?.hwm || 0);
  hwm = Math.max(hwm, initialPrice);
  if (active && active.stopPrice > 0) hwm = Math.max(hwm, active.stopPrice / (1 - cfg.trail));
  hwm = roundInc(hwm, PRICE_INC);

  ST = {
    product: cfg.product,
    size,
    hwm,
    active,
    updatedAt: new Date().toISOString(),
  };

  log(`init: size=${size} hwm=${hwm} trail=${cfg.trail} targetStop=${roundInc(hwm * (1 - cfg.trail), PRICE_INC)}`);
  if (active) log(`active stop: order=${active.orderId} stop=${active.stopPrice} limit=${active.limitPrice} size=${active.size}`);
  else log('no resting stop found at init');
  saveState(ST);
}

function placeNew(targetStop) {
  const limit = roundInc(targetStop - cfg.limitGap, PRICE_INC);
  if (!(limit > 0)) { log(`computed non-positive limit ${limit}; skipping`); return; }
  if (!cfg.live) {
    log(`DRY-RUN would place stop_limit SELL ${cfg.product} size=${ST.size} stop=${fmt(targetStop, PRICE_INC)} limit=${fmt(limit, PRICE_INC)}`);
    ST.active = { orderId: 'DRY-RUN', stopPrice: roundInc(targetStop, PRICE_INC), limitPrice: limit, size: ST.size, status: 'OPEN' };
    return;
  }
  const cid = randomUUID();
  const res = sh([
    'orders', 'create',
    `product_id=${cfg.product}`,
    'side=SELL',
    'type=stop_limit',
    `base_size=${ST.size}`,
    `limit_price=${fmt(limit, PRICE_INC)}`,
    `stop_price=${fmt(targetStop, PRICE_INC)}`,
    'stop_direction=down',
    `client_order_id=${cid}`,
  ]);
  const newId = res?.order_id;
  if (!newId) halt(`create returned no order_id: ${JSON.stringify(res).slice(0, 300)}`);
  const v = getOrder(newId);
  if (v.status !== 'OPEN') halt(`new stop ${newId} is ${v.status} (expected OPEN)`);
  lastMoveAt = Date.now();
  ST.active = { orderId: newId, stopPrice: roundInc(targetStop, PRICE_INC), limitPrice: limit, size: ST.size, status: 'OPEN' };
  ST.updatedAt = new Date().toISOString();
  saveState(ST);
  log(`placed: order=${newId} stop=${fmt(targetStop, PRICE_INC)} limit=${fmt(limit, PRICE_INC)}`);
}

function moveStop(targetStop) {
  const target = roundInc(targetStop, PRICE_INC);
  const limit = roundInc(target - cfg.limitGap, PRICE_INC);
  if (!(limit > 0)) { log(`computed non-positive limit ${limit}; skipping move`); return; }
  const cur = ST.active;

  if (!cfg.live) {
    log(`DRY-RUN would move stop ${cur.stopPrice} -> ${fmt(target, PRICE_INC)} (limit ${fmt(limit, PRICE_INC)}) [order ${cur.orderId}]`);
    ST.active = { ...cur, stopPrice: target, limitPrice: limit };
    lastMoveAt = Date.now();
    return;
  }

  // 1. confirm the resting order is still OPEN before cancelling
  const pre = getOrder(cur.orderId);
  if (pre.status !== 'OPEN') {
    if (isFilled(pre.status)) halt(`active stop ${cur.orderId} already FILLED — position exited; stopping follower`);
    return halt(`active stop ${cur.orderId} is ${pre.status} (not OPEN); stopping follower`);
  }

  log(`moving stop ${cur.stopPrice} -> ${fmt(target, PRICE_INC)} (cancel ${cur.orderId})`);

  // 2. cancel + verify
  sh(['orders', 'cancel', `order_ids:=["${cur.orderId}"]`]);
  const post = getOrder(cur.orderId);
  if (isFilled(post.status)) halt(`stop ${cur.orderId} FILLED during move — position exited; no replacement created`);
  if (!isCanceled(post.status)) {
    halt(`cancel of ${cur.orderId} not confirmed (status ${post.status}); NOT creating a replacement`);
  }

  // 3. create replacement (single attempt; on failure halt loudly — do not silently retry)
  let created;
  try {
    created = sh([
      'orders', 'create',
      `product_id=${cfg.product}`,
      'side=SELL',
      'type=stop_limit',
      `base_size=${ST.size}`,
      `limit_price=${fmt(limit, PRICE_INC)}`,
      `stop_price=${fmt(target, PRICE_INC)}`,
      'stop_direction=down',
      `client_order_id=${randomUUID()}`,
    ]);
  } catch (e) {
    halt(`CREATE FAILED after cancel — NO RESTING STOP RIGHT NOW: ${e.message}`);
  }
  const newId = created?.order_id;
  if (!newId) halt(`create returned no order_id — NO RESTING STOP: ${JSON.stringify(created).slice(0, 300)}`);

  // 4. verify new order
  const v = getOrder(newId);
  if (v.status !== 'OPEN') halt(`replacement ${newId} status ${v.status} (expected OPEN)`);

  lastMoveAt = Date.now();
  ST.active = { orderId: newId, stopPrice: target, limitPrice: limit, size: ST.size, status: 'OPEN' };
  ST.updatedAt = new Date().toISOString();
  saveState(ST);
  log(`stop moved: order=${newId} stop=${fmt(target, PRICE_INC)} limit=${fmt(limit, PRICE_INC)}`);
}

function onPrice(rawPrice, q) {
  if (stopped) return;
  const price = Number(rawPrice);
  if (!(price > 0)) return;

  if (price > ST.hwm) {
    ST.hwm = roundInc(price, PRICE_INC);
    ST.updatedAt = new Date().toISOString();
    saveState(ST);
  }
  const target = roundInc(ST.hwm * (1 - cfg.trail), PRICE_INC);

  if (!ST.active) {
    // no resting stop: place one at the current target
    placeNew(target);
    return;
  }

  if (target >= ST.active.stopPrice + cfg.minStep) {
    if (Date.now() - lastMoveAt < cfg.minIntervalMs) return; // throttled
    moveStop(target);
    return;
  }

  // If price has fallen to/through the resting stop, check whether it triggered
  if (price <= ST.active.stopPrice) reconcile(true);
}

function reconcile(isUrgent) {
  if (stopped || !ST?.active) return;
  attemptReconcile: try {
    const cur = getOrder(ST.active.orderId);
    if (cur.status === 'OPEN') return;
    if (isFilled(cur.status)) {
      log(`resting stop ${ST.active.orderId} is FILLED — position exited. stopping follower.`);
      ST.active.status = cur.status;
      saveState(ST);
      stopped = true;
      process.exit(0);
    }
    if (isCanceled(cur.status)) {
      log(`resting stop ${ST.active.orderId} was CANCELLED externally — stopping follower.`);
      ST.active = null;
      saveState(ST);
      stopped = true;
      process.exit(0);
    }
    log(`resting stop ${ST.active.orderId} is now ${cur.status}`);
  } catch (e) {
    log('reconcile error:', e.message);
  }
}

// ---------- loops ----------

function tick() {
  if (stopped) return;
  try {
    const q = quote();
    const p = cfg.priceField === 'bid' ? q.bid : cfg.priceField === 'ask' ? q.ask : q.mid;
    onPrice(p, q);
  } catch (e) {
    log('tick error:', e.message);
  }
}

function startPoll() {
  log(`polling ${cfg.product} every ${cfg.pollMs}ms (${cfg.live ? 'LIVE' : 'DRY-RUN'})`);
  tick();
  const t = setInterval(tick, cfg.pollMs);
  const r = setInterval(() => reconcile(false), cfg.reconcileMs);
  const stop = () => { clearInterval(t); clearInterval(r); saveState(ST); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

function startWatch() {
  log(`watching ${cfg.product} via ticker stream (${cfg.live ? 'LIVE' : 'DRY-RUN'})`);
  // one snapshot first so we have a quote + reconcile even before the first event
  tick();
  const child = spawn('coinbase', ['products', 'ticker', cfg.product, '--watch'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    line = line.trim();
    if (!line) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    const bid = Number(ev.bid), ask = Number(ev.ask), last = Number(ev.price);
    let p;
    if (cfg.priceField === 'bid') p = bid;
    else if (cfg.priceField === 'ask') p = ask;
    else if (cfg.priceField === 'mid') p = (bid > 0 && ask > 0) ? (bid + ask) / 2 : last;
    else p = last;
    onPrice(p, { bid, ask, mid: p });
  });
  child.on('exit', (code) => {
    log(`ticker watch exited (${code}); falling back to poll`);
    if (!stopped) startPoll();
  });
  const r = setInterval(() => reconcile(false), cfg.reconcileMs);
  const stop = () => { try { child.kill('SIGTERM'); } catch {} clearInterval(r); saveState(ST); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

// ---------- main ----------

log(`trailing-stop ${cfg.live ? 'LIVE' : 'DRY-RUN'} product=${cfg.product} trail=${cfg.trail} limitGap=${cfg.limitGap} minStep=${cfg.minStep}`);
init();

if (cfg.once) {
  tick();
  if (ST.active && cfg.live) reconcile(false);
  log(`once: hwm=${ST.hwm} activeStop=${ST.active?.stopPrice ?? 'none'} target=${roundInc(ST.hwm * (1 - cfg.trail), PRICE_INC)}`);
  process.exit(0);
}

if (cfg.source === 'watch') startWatch();
else startPoll();
