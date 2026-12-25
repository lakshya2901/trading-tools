'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sahi-client-test-'));
process.env.SAHI_DATA_DIR = dir;
const sahi = require('../src/sahi');
const { SahiClient, toAngelRaw, parseScripMaster, angelTimeString } = require('../src/sahi/client');

const HEAD = 'id,isin,symbol,company_name,series,underlying_symbol,exchange,segment,token,instrument_type,option_type,expiry_date,strike_price,lot_size,tick_size,freeze_quantity,price_precision,price_multiplier';
const stocks = [];
for (let i = 0; i < 600; i++) stocks.push(`${20000 + i},INE${i},STK${i},Stock ${i},EQ,,NSE,NSE,${1000 + i},STK,,,0.00,1,0.05,0,2,1`);
const CSV = [
  HEAD,
  '12027,INE002A01018,RELIANCE,Reliance Industries,EQ,,NSE,NSE,2885,STK,,,0.00,1,0.10,0,2,1',
  '99,INE0,M&M,"Mahindra & Mahindra, Ltd",EQ,,NSE,NSE,2031,STK,,,0.00,1,0.10,0,2,1',
  '2026187,,RELIANCE29DEC26F,,,RELIANCE,NSE,NFO,57001,FUTSTK,,29-12-2026,0.00,500,0.10,0,2,1',
  '2080122,,RELIANCE25JAN27F,,,RELIANCE,NSE,NFO,57002,FUTSTK,,25-01-2027,0.00,500,0.10,0,2,1',
  '5,,011NSETEST29DEC26F,,,011NSETEST,NSE,NFO,9,FUTSTK,,29-12-2026,0.00,1,0.10,0,2,1',
  '10854,,,Nifty 50,,,NSE,NSE,26000,IDX,,,0.00,0,0.00,0,0,0',
  ...stocks,
].join('\n');

const QUOTE = {
  last_trade_price: 122880, last_trade_time: Date.UTC(2026, 11, 24, 9, 59, 59), volume_today: 6463204, average_price: 122500,
  open_price: 123000, high_price: 123580, low_price: 122340, prev_close_price: 123500, open_interest: 0,
  total_buy_qty: 5000, total_sell_qty: 4000,
  best_buys: [{ price: 122875, qty: 100, num_orders: 3 }], best_sells: [{ price: 122880, qty: 250, num_orders: 2 }],
};

let calls;
let handler;
const realFetch = global.fetch;
function install() {
  calls = [];
  global.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    calls.push({ url: String(url), auth: opts.headers?.Authorization });
    const r = await handler(u, opts);
    const headers = new Map(Object.entries(r.headers || {}));
    return { ok: r.status >= 200 && r.status < 300, status: r.status, headers: { get: k => headers.get(k.toLowerCase()) ?? null }, json: async () => r.body, text: async () => r.text ?? JSON.stringify(r.body) };
  };
}
const goodHandler = async u => {
  if (u.pathname === '/api/v1/apikeys/token') return { status: 200, body: { access_token: 'tok1', expires_at: new Date(Date.now() + 3600_000).toISOString(), scope: 'marketdata.read' } };
  if (u.pathname.endsWith('instruments.csv')) return { status: 200, text: CSV };
  return { status: 404, body: { code: 'NOT_FOUND', message: 'no route in test' } };
};

test.before(() => {
  sahi.saveConfig({ keyId: 'pk_TESTKEY1234', secret: 'sahi_sk_TESTSECRET1' });
  install();
});
test.after(() => {
  global.fetch = realFetch;
  sahi.clearConfig();
});

test('angelTimeString writes IST in the form the Angel code reads', () => {
  assert.equal(angelTimeString(Date.UTC(2026, 11, 24, 9, 59, 59)), '24-Dec-2026 15:29:59');
  assert.equal(angelTimeString(0), '');
});

test('a Sahi quote becomes an Angel-shaped raw quote (paise to rupees, depth levels, times)', () => {
  const r = toAngelRaw(12027, QUOTE);
  assert.equal(r.symbolToken, '12027');
  assert.equal(r.ltp, 1228.8);
  assert.equal(r.close, 1235);
  assert.equal(r.tradeVolume, 6463204);
  assert.deepEqual(r.depth.buy, [{ price: 1228.75, quantity: 100 }]);
  assert.equal(r.exchTradeTime, '24-Dec-2026 15:29:59');
  assert.equal(toAngelRaw(1, null), null);
});

test('parseScripMaster keeps NSE stocks and stock futures, soonest expiry first, and drops exchange test contracts', () => {
  const { eq, futs } = parseScripMaster(CSV, sahi.splitCsvLine);
  assert.equal(eq.get('RELIANCE').instrumentToken, '12027');
  assert.equal(eq.get('RELIANCE').exchangeToken, '2885');
  assert.equal(eq.get('M&M').name, 'Mahindra & Mahindra, Ltd');
  assert.equal(eq.has('NIFTY 50'), false);
  assert.deepEqual(futs.get('RELIANCE').map(f => f.tradingSymbol), ['RELIANCE29DEC26F', 'RELIANCE25JAN27F']);
  assert.equal(futs.get('RELIANCE')[0].expiry, Date.UTC(2026, 11, 29, 10, 0, 0));
  assert.equal(futs.has('011NSETEST'), false);
});

test('the client signs in, maps instruments and returns normalised quotes through the Angel code path', async () => {
  handler = async (u, o) => {
    if (u.pathname === '/v1/marketdata/quotes') {
      const ids = u.searchParams.getAll('i');
      return { status: 200, body: { data: Object.fromEntries(ids.map(i => [i, i === '12027' ? QUOTE : null])) } };
    }
    return goodHandler(u, o);
  };
  const c = new SahiClient({ dataDir: dir, quoteGapMs: 1, candleGapMs: 1 });
  assert.equal(c.provider, 'sahi');
  assert.equal(c.isConnected(), false);
  assert.equal(await c.ensureSession(), true);
  assert.equal(c.isConnected(), true);
  await c.ensureInstruments(true);
  assert.equal(c.instrumentBySymbol.get('RELIANCE').instrumentToken, '12027');
  assert.equal(c.activeFutures('RELIANCE', Date.UTC(2026, 11, 24)).length, 2);
  assert.ok(fs.existsSync(path.join(dir, 'sahi-instruments-map.json')), 'the Sahi map is kept in its own file, not the Angel one');
  const q = await c.fetchQuotes(['RELIANCE', 'STK1']);
  assert.equal(q.RELIANCE.ltp, 1228.8);
  assert.equal(q.RELIANCE.prev, 1235);
  assert.equal(q.RELIANCE.chg_pct, -0.5);
  assert.equal(q.RELIANCE.volume, 6463204);
  assert.equal(q.RELIANCE.vwap, 1225);
  assert.equal(q.RELIANCE.depth.sell[0].quantity, 250);
  assert.equal(q.RELIANCE.lastTradeDate, '2026-12-24');
  assert.equal(q.STK1, undefined, 'an unknown/untraded id comes back null and is skipped');
  const quoteCalls = calls.filter(x => x.url.includes('/marketdata/quotes'));
  assert.ok(quoteCalls.every(x => x.auth === 'Bearer tok1'));
  const st = c.getStatus();
  assert.equal(st.provider, 'sahi');
  assert.equal(st.connected, true);
  assert.equal(st.tokenType, 'sahi_token');
  assert.ok(!JSON.stringify(st).includes('tok1') && !JSON.stringify(st).includes('TESTSECRET'));
});

test('quotes go 100 to a request', async () => {
  handler = async (u, o) => {
    if (u.pathname === '/v1/marketdata/quotes') return { status: 200, body: { data: Object.fromEntries(u.searchParams.getAll('i').map(i => [i, QUOTE])) } };
    return goodHandler(u, o);
  };
  const c = new SahiClient({ dataDir: dir, quoteGapMs: 1, candleGapMs: 1 });
  await c.ensureSession();
  await c.ensureInstruments(true);
  calls.length = 0;
  const syms = Array.from({ length: 250 }, (_, i) => `STK${i}`);
  const q = await c.fetchQuotes(syms);
  const batches = calls.filter(x => x.url.includes('/marketdata/quotes')).map(x => new URL(x.url).searchParams.getAll('i').length);
  assert.deepEqual(batches, [100, 100, 50]);
  assert.equal(Object.keys(q).length, 250);
});

test('intraday candles: paise to rupees, window sent in epoch ms, older pages followed', async () => {
  const day = Date.UTC(2026, 11, 23, 3, 45, 0); // 09:15 IST
  const bar = (i, px) => [day + i * 60000, px, px + 50, px - 50, px + 20, 1000 + i];
  handler = async (u, o) => {
    if (u.pathname === '/v1/marketdata/candles') {
      assert.equal(u.searchParams.get('size'), '1m');
      assert.equal(u.searchParams.get('instrument_id'), '12027');
      const to = Number(u.searchParams.get('to'));
      if (to > day + 2 * 60000) return { status: 200, body: { candles: [bar(2, 250200), bar(3, 250300)], has_more: true } }; // the newest two; older were clipped
      return { status: 200, body: { candles: [bar(0, 250000), bar(1, 250100)], has_more: false } };
    }
    return goodHandler(u, o);
  };
  const c = new SahiClient({ dataDir: dir, quoteGapMs: 1, candleGapMs: 1 });
  await c.ensureSession();
  await c.ensureInstruments(true);
  const bars = await c.fetchSessionCandles('RELIANCE', '2026-12-23', 'minutes', 1);
  assert.equal(bars.length, 4);
  assert.deepEqual(bars.map(b => b.o), [2500, 2501, 2502, 2503]);
  assert.equal(bars[0].c, 2500.2);
  assert.equal(bars[0].v, 1000);
  assert.ok(bars.every((b, i) => i === 0 || b.ts > bars[i - 1].ts), 'oldest first');
  assert.equal(bars[0].iso, '2026-12-23T09:15:00+0530');
  const calls2 = calls.filter(x => x.url.includes('/candles'));
  assert.equal(calls2.length, 2);
  assert.equal(new URL(calls2[0].url).searchParams.get('include_partial'), 'true');
  assert.equal(await c.fetchSessionCandles('RELIANCE', '2026-12-23', 'minutes', 10), null, 'Sahi has no 10-minute candles');
});

test('daily candles for a futures contract carry open interest from the same request', async () => {
  const d0 = Date.UTC(2026, 11, 22, 18, 30, 0); // midnight IST 23 Dec
  handler = async (u, o) => {
    if (u.pathname === '/v1/marketdata/candles') {
      assert.equal(u.searchParams.get('size'), '1d');
      assert.equal(u.searchParams.get('oi'), 'true');
      assert.equal(u.searchParams.get('include_partial'), 'false');
      assert.equal(Number(u.searchParams.get('from')), d0, 'a daily window starts at midnight IST so a midnight-stamped bar is included');
      return { status: 200, body: { candles: [[d0, 250000, 251000, 249000, 250500, 90000, 4200000]], has_more: false } };
    }
    return goodHandler(u, o);
  };
  const c = new SahiClient({ dataDir: dir, quoteGapMs: 1, candleGapMs: 1 });
  await c.ensureSession();
  await c.ensureInstruments(true);
  const bars = await c.fetchDailyCandlesByKey('NFO:RELIANCE29DEC26F', '2026-12-23', '2026-12-24');
  assert.equal(bars.length, 1);
  assert.equal(bars[0].oi, 4200000);
  assert.equal(bars[0].c, 2505);
});

test('a long 429 pause fails that kind of request at once, and the other kind keeps working', async () => {
  handler = async (u, o) => {
    if (u.pathname === '/v1/marketdata/candles') return { status: 429, headers: { 'retry-after': '30' }, body: { code: 'RATE_LIMITED', message: 'rate limit exceeded' } };
    if (u.pathname === '/v1/marketdata/quotes') return { status: 200, body: { data: { 12027: QUOTE } } };
    return goodHandler(u, o);
  };
  const c = new SahiClient({ dataDir: dir, quoteGapMs: 1, candleGapMs: 1 });
  await c.ensureSession();
  await c.ensureInstruments(true);
  await assert.rejects(() => c._candles('NSE', '12027', 'ONE_MINUTE', '2026-12-23 09:15', '2026-12-23 15:30'), /rate limit/);
  const wait = c.pauses.candle - Date.now();
  assert.ok(wait > 29000 && wait <= 30100, `paused ${wait} ms`);
  await assert.rejects(() => c._candles('NSE', '12027', 'ONE_MINUTE', '2026-12-23 09:15', '2026-12-23 15:30'), /slow down/);
  const q = await c.fetchQuotes(['RELIANCE']);
  assert.equal(q.RELIANCE.ltp, 1228.8);
});

test('a short 429 pause is waited out and the request goes through', async () => {
  let tries = 0;
  handler = async (u, o) => {
    if (u.pathname === '/v1/marketdata/quotes') {
      tries++;
      return tries === 1 ? { status: 429, headers: { 'retry-after': '1' }, body: { code: 'RATE_LIMITED', message: 'rate limit exceeded' } } : { status: 200, body: { data: { 12027: QUOTE } } };
    }
    return goodHandler(u, o);
  };
  const c = new SahiClient({ dataDir: dir, quoteGapMs: 1, candleGapMs: 1 });
  await c.ensureSession();
  await c.ensureInstruments(true);
  // Sahi's smallest pause is 2 s (Retry-After is clamped to at least 2)
  const t = Date.now();
  const q = await c.fetchQuotes(['RELIANCE']);
  assert.equal(q.RELIANCE.ltp, 1228.8);
  assert.equal(tries, 2);
  assert.ok(Date.now() - t >= 1900, 'it waited');
});

test('a 401 mints a fresh token once and retries; a second 401 marks the session failed', async () => {
  let mints = 0;
  let quoteTries = 0;
  handler = async (u, o) => {
    if (u.pathname === '/api/v1/apikeys/token') {
      mints++;
      return { status: 200, body: { access_token: `tok${mints}`, expires_at: new Date(Date.now() + 3600_000).toISOString(), scope: 'marketdata.read' } };
    }
    if (u.pathname === '/v1/marketdata/quotes') {
      quoteTries++;
      return o.headers.Authorization === 'Bearer tok1' ? { status: 401, body: { code: 'UNAUTHORIZED', message: 'token revoked' } } : { status: 200, body: { data: { 12027: QUOTE } } };
    }
    return goodHandler(u, o);
  };
  sahi.invalidateToken();
  const c = new SahiClient({ dataDir: dir, quoteGapMs: 1, candleGapMs: 1 });
  await c.ensureSession();
  await c.ensureInstruments(true);
  const q = await c.fetchQuotes(['RELIANCE']);
  assert.equal(q.RELIANCE.ltp, 1228.8);
  assert.equal(mints, 2, 'one fresh token after the 401');
  assert.equal(quoteTries, 2);

  handler = async (u, o) => (u.pathname === '/v1/marketdata/quotes' ? { status: 401, body: { code: 'UNAUTHORIZED', message: 'nope' } } : goodHandler(u, o));
  await assert.rejects(() => c._quoteRaw('NSE', ['12027']), /rejected the token/);
  assert.equal(c.authFailed, true);
  assert.equal(c.isConnected(), false);
});

test('without an approved key the client is not connected and says why', async () => {
  handler = async u => (u.pathname === '/api/v1/apikeys/token'
    ? { status: 403, body: { code: 'Forbidden', message: 'The API key has not been approved for the current trading day' } }
    : goodHandler(u));
  sahi.invalidateToken();
  const c = new SahiClient({ dataDir: dir, quoteGapMs: 1, candleGapMs: 1 });
  assert.equal(await c.ensureSession(), false);
  assert.match(c.lastError, /not been approved for the current trading day/);
  assert.match(c.lastError, /approved in the Sahi API Dashboard each trading day/);
  assert.equal(c.isConnected(), false);
});

test('after a refusal the feed keeps saying why while it waits; a button press (force) asks again at once', async () => {
  let approved = false;
  handler = async u => (u.pathname === '/api/v1/apikeys/token'
    ? approved
      ? { status: 200, body: { access_token: 'tokX', expires_at: new Date(Date.now() + 3600_000).toISOString(), scope: 'marketdata.read' } }
      : { status: 403, body: { code: 'Forbidden', message: 'The API key has not been approved for the current trading day' } }
    : goodHandler(u));
  sahi.invalidateToken();
  const c = new SahiClient({ dataDir: dir, quoteGapMs: 1, candleGapMs: 1 });
  assert.equal(await c.ensureSession(), false);
  const reason = c.lastError;
  assert.equal(await c.ensureSession(), false, 'inside the backoff the feed does not ask Sahi again');
  assert.equal(c.lastError, reason, 'and it still says the real reason, not "paused"');
  approved = true;
  assert.equal(await c.ensureSession(), false, 'the background feed is still waiting out the backoff');
  assert.equal(await c.ensureSession(true), true, 'a button press asks again straight away');
  assert.equal(c.isConnected(), true);
});
