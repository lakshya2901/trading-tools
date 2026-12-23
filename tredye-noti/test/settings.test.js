'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { WebSocketServer } = require('ws');
const { TredyeFlowService } = require('../src/service/flow-service');
const { UpstoxClient } = require('../src/upstox/client');
const { createDashboardServer } = require('../src/server/server');

function makeService(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-settings-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, '');
  const svc = new TredyeFlowService({
    dryRun: true,
    dbPath: path.join(dir, 'flow.db'),
    envPath,
    upstox: { tokenFile: path.join(dir, 'up-token.json'), instrumentsFile: path.join(dir, 'up-instr.json') },
  });
  t.after(() => {
    try {
      svc.store.close();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { svc, envPath };
}

async function serve(t, svc) {
  const { server } = createDashboardServer(svc);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return (route, body) =>
    fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

test('polling outside market hours follows POLL_ALWAYS, and a rule saved in Settings overrides it', t => {
  const before = process.env.POLL_ALWAYS;
  t.after(() => {
    if (before === undefined) delete process.env.POLL_ALWAYS;
    else process.env.POLL_ALWAYS = before;
  });
  const { svc } = makeService(t);
  assert.strictEqual(svc.config.pollAlways, undefined, 'config.json does not set it');

  delete process.env.POLL_ALWAYS;
  assert.strictEqual(svc.shouldPollAlways(), false, 'default: market hours only, as .env.example says');
  process.env.POLL_ALWAYS = 'false';
  assert.strictEqual(svc.shouldPollAlways(), false, 'POLL_ALWAYS=false used to be ignored');
  process.env.POLL_ALWAYS = 'TRUE ';
  assert.strictEqual(svc.shouldPollAlways(), true);

  svc.updateConfig({ pollAlways: false });
  assert.strictEqual(svc.shouldPollAlways(), false, 'a saved rule wins over .env');
  process.env.POLL_ALWAYS = 'false';
  svc.updateConfig({ pollAlways: true });
  assert.strictEqual(svc.shouldPollAlways(), true);
});

test('Save Rules refuses a value that is not a number, instead of storing NaN', async t => {
  const { svc } = makeService(t);
  const post = await serve(t, svc);
  const before = { ...svc.config };

  for (const bad of [{ topN: 'abc' }, { pollIntervalSec: null }, { minPrice: '' }, { obProximityPct: {} }]) {
    const res = await post('/api/settings', { ...bad, minAgree: 3 });
    assert.strictEqual(res.status, 400, JSON.stringify(bad));
    const out = await res.json();
    assert.strictEqual(out.ok, false);
    assert.match(out.error, new RegExp(`^${Object.keys(bad)[0]} must be a number$`));
  }
  assert.deepStrictEqual(svc.config, before, 'a refused save changes nothing, not even the valid fields');

  const ok = await post('/api/settings', { topN: '7', pollIntervalSec: 999, minAgree: 0, watchlist: ['tcs', ' infy '] });
  assert.strictEqual(ok.status, 200);
  const { config } = await ok.json();
  assert.strictEqual(config.topN, 7);
  assert.strictEqual(config.pollIntervalSec, 300, 'clamped into range');
  assert.strictEqual(config.minAgree, 1);
  assert.deepStrictEqual(config.watchlist, ['TCS', 'INFY']);
});

test('Apply Provider will not switch to a broker that is not connected', async t => {
  const { svc, envPath } = makeService(t);
  const post = await serve(t, svc);
  svc.upstox.isConnected = () => true;
  svc.zerodhaMcp.isConnected = () => false;
  assert.strictEqual(svc.marketProvider, 'upstox');

  const res = await post('/api/provider', { provider: 'zerodha_mcp' });
  assert.strictEqual(res.status, 400);
  const out = await res.json();
  assert.strictEqual(out.ok, false);
  assert.match(out.error, /^Zerodha Kite MCP is not connected/);
  assert.strictEqual(out.marketProvider, 'upstox');
  assert.strictEqual(svc.marketProvider, 'upstox', 'still on Upstox, so market data keeps flowing');
  assert.strictEqual(fs.readFileSync(envPath, 'utf8'), '', 'nothing saved to .env');

  // once Zerodha is connected the same switch works, and is saved for the next start
  svc.zerodhaMcp.isConnected = () => true;
  const ok = await post('/api/provider', { provider: 'zerodha_mcp' });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(svc.marketProvider, 'zerodha_mcp');
  assert.match(fs.readFileSync(envPath, 'utf8'), /^MARKET_DATA_PROVIDER=zerodha_mcp$/m);

  // Upstox without a token: refused the same way; choosing the active broker again is a no-op
  svc.upstox.isConnected = () => false;
  assert.strictEqual((await post('/api/provider', { provider: 'upstox' })).status, 400);
  assert.strictEqual((await post('/api/provider', { provider: 'zerodha_mcp' })).status, 200);
});

test('a refused Upstox live feed is recorded until the socket opens, and a clean stop sends a close frame', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-ws-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const up = new UpstoxClient({ tokenFile: path.join(dir, 't.json'), instrumentsFile: path.join(dir, 'i.json') });
  up.isConnected = () => true;
  up.accessToken = 'test-token';
  up.wsWantedKeys = ['NSE_EQ|INE002A01018'];
  t.after(() => up.stopWebSocket());

  // a feed server that refuses every connection, as Upstox does with HTTP 403
  const refuse = http.createServer();
  refuse.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'));
  await new Promise(resolve => refuse.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => refuse.close(resolve)));
  up.apiRequest = async () => ({ status: 'success', data: { authorized_redirect_uri: `ws://127.0.0.1:${refuse.address().port}/feed` } });

  const t0 = Date.now();
  await up.connectWebSocketInternal();
  for (let i = 0; i < 100 && !up.getStatus().wsError; i++) await new Promise(r => setTimeout(r, 20));
  let st = up.getStatus();
  assert.strictEqual(st.wsConnected, false);
  assert.strictEqual(st.wsError, 'Upstox refused the live feed (HTTP 403)');
  assert.ok(st.wsErrorSince >= t0);
  const since = st.wsErrorSince;
  await new Promise(r => setTimeout(r, 50));
  clearTimeout(up.wsReconnectTimer); // the client would retry in ~3 s; the test reconnects itself

  // a later successful REST call clears lastError; the feed failure stays on record
  up.lastError = null;
  up.noteWsError('Unexpected server response: 403');
  st = up.getStatus();
  assert.strictEqual(st.lastError, null);
  assert.strictEqual(st.wsError, 'Upstox refused the live feed (HTTP 403)');
  assert.strictEqual(st.wsErrorSince, since, 'keeps the time it first went down');

  // the feed accepts again: the record clears as soon as the socket opens
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => wss.once('listening', resolve));
  t.after(() => {
    for (const c of wss.clients) c.terminate();
    return new Promise(resolve => wss.close(resolve));
  });
  const closeCodes = [];
  wss.on('connection', sock => sock.on('close', code => closeCodes.push(code)));
  up.apiRequest = async () => ({ status: 'success', data: { authorized_redirect_uri: `ws://127.0.0.1:${wss.address().port}/feed` } });
  await up.connectWebSocketInternal();
  for (let i = 0; i < 100 && !up.wsConnected; i++) await new Promise(r => setTimeout(r, 20));
  st = up.getStatus();
  assert.strictEqual(st.wsConnected, true);
  assert.strictEqual(st.wsError, null);
  assert.strictEqual(st.wsErrorSince, null);

  // stopping on purpose closes the socket properly (not a dropped connection, 1006), with no error
  up.stopWebSocket();
  for (let i = 0; i < 100 && closeCodes.length === 0; i++) await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(closeCodes.length, 1);
  assert.notStrictEqual(closeCodes[0], 1006);
  assert.strictEqual(up.getStatus().wsError, null);
});

test('the service stops its loops, feeds and server cleanly', async t => {
  const { svc } = makeService(t);
  const calls = [];
  svc.upstox.stopWebSocket = () => calls.push('upstox');
  svc.zerodhaMcp.stopWebSocket = () => calls.push('zerodha');
  svc.pollTimer = setInterval(() => {}, 60000);
  const { server } = createDashboardServer(svc);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  svc.server = server;
  const closed = new Promise(resolve => server.once('close', resolve));
  svc.stop();
  await closed;
  assert.deepStrictEqual(calls, ['upstox', 'zerodha']);
  assert.strictEqual(svc.pollTimer, null);
  assert.strictEqual(server.listening, false);
});

// ---- the Settings page script, run against a minimal fake page ----

function runSettingsPage(state, routes = {}) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'client', 'settings', 'settings-controller.js'), 'utf8');
  const nodes = new Map();
  const node = id => {
    if (nodes.has(id)) return nodes.get(id);
    const listeners = {};
    const classes = new Set();
    const n = {
      id,
      value: '',
      textContent: '',
      className: '',
      placeholder: '',
      title: '',
      hidden: false,
      disabled: false,
      required: false,
      type: 'text',
      dataset: {},
      labels: [],
      style: {},
      classList: {
        add: (...c) => c.forEach(x => classes.add(x)),
        remove: (...c) => c.forEach(x => classes.delete(x)),
        toggle: (c, on) => ((on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c), classes.has(c)),
        contains: c => classes.has(c),
      },
      setAttribute() {},
      getAttribute: () => null,
      removeAttribute() {},
      hasAttribute: () => false,
      addEventListener: (type, fn) => (listeners[type] = listeners[type] || []).push(fn),
      append() {},
      focus() {},
      reset() {},
      matches: () => false,
      closest: () => null,
      checkValidity: () => true,
      querySelector: () => null,
      querySelectorAll: () => [],
      async fire(type) {
        for (const fn of listeners[type] || []) await fn({ preventDefault() {}, target: n });
      },
    };
    nodes.set(id, n);
    return n;
  };
  const requests = [];
  const fetch = async (url, opts = {}) => {
    requests.push({ url, body: opts.body });
    const route = routes[url];
    const [status, body] = route ? route(opts) : url === '/api/state' ? [200, state()] : [200, { ok: true }];
    return { ok: status < 400, status, json: async () => body };
  };
  let ticker = null;
  const document = {
    getElementById: node,
    createElement: () => node(`anon-${nodes.size}`),
    body: { append() {} },
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener() {},
    activeElement: null,
  };
  const context = {
    document,
    window: { addEventListener() {}, location: {} },
    CSS: { supports: () => true },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: {},
    fetch,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => (ms === 15000 ? (ticker = fn) : null),
    console,
  };
  vm.runInNewContext(src, context);
  const settle = () => new Promise(r => setTimeout(r, 20));
  return { node, requests, settle, tick: () => ticker && ticker() };
}

const upstoxState = upstox => ({
  upstox: { configured: true, hasApiKey: true, hasToken: true, connected: true, tokenType: 'analytics', expiresInDays: 333, ...upstox },
  zerodhaMcp: { configured: true, connected: false, hasToken: false },
  marketProvider: 'upstox',
  config: { pollIntervalSec: 60, topN: 5, minAgree: 4, obProximityPct: 0.5, confirmPolls: 2, minPrice: 0, watchlist: [], ignoreSymbols: [] },
});

test('Settings shows a live feed that Upstox is refusing, and recovers on the next refresh', async () => {
  let upstox = {
    wsConnected: false,
    wsError: 'Upstox refused the live feed (HTTP 403)',
    wsErrorSince: Date.parse('2026-12-16T15:28:27+05:30'),
    wsRetryAt: Date.parse('2026-12-16T15:43:27+05:30'),
  };
  const page = runSettingsPage(() => upstoxState(upstox));
  await page.settle();
  const badge = page.node('upstoxStatusBadge');
  const meta = page.node('upstoxTokenMeta');
  assert.strictEqual(badge.textContent, 'Connected · 1-Year Analytics Token · Live feed down');
  assert.strictEqual(badge.className, 'status-pill warn');
  assert.match(meta.textContent, /Live feed down: Upstox refused the live feed \(HTTP 403\) since 16 Dec 2026, 03:28 pm IST\. Upstox refuses it while all of your account’s feed connections \(2, or 5 with Upstox Plus, across every app and script\) are in use\. Prices still update on every poll; next try at 03:43 pm IST\.$/);
  assert.strictEqual(meta.className, 'help-text is-err');
  // Zerodha never set up: neutral, not an amber "Configured" (the hosted URL is only a default)
  assert.strictEqual(page.node('zerodhaStatusBadge').textContent, 'Not connected');
  assert.strictEqual(page.node('zerodhaStatusBadge').className, 'status-pill');

  // the periodic refresh picks up the recovery without touching a rule being edited
  page.node('cfgTopN').value = '9';
  page.node('marketProviderSelect').value = 'zerodha_mcp';
  upstox = { wsConnected: true, wsError: null };
  await page.tick();
  await page.settle();
  assert.strictEqual(badge.textContent, 'Connected · 1-Year Analytics Token · WS Live');
  assert.strictEqual(badge.className, 'status-pill ok');
  assert.doesNotMatch(meta.textContent, /Live feed down/);
  assert.strictEqual(page.node('cfgTopN').value, '9', 'an unsaved edit survives the refresh');
  assert.strictEqual(page.node('marketProviderSelect').value, 'zerodha_mcp');
});

test('Settings says why a rules save or a provider switch was refused', async () => {
  const page = runSettingsPage(() => upstoxState({ wsConnected: true }), {
    '/api/settings': () => [400, { ok: false, error: 'topN must be a number' }],
    '/api/provider': () => [400, { ok: false, error: 'Zerodha Kite MCP is not connected: click Login via Kite MCP, then Verify & Activate MCP.' }],
  });
  await page.settle();

  await page.node('rulesForm').fire('submit');
  const rulesMsg = page.node('rulesStatusMsg');
  assert.strictEqual(rulesMsg.textContent, 'Rules not saved: topN must be a number.');
  assert.strictEqual(rulesMsg.className, 'form-status err');
  assert.ok(!page.requests.some(r => r.url === '/api/poll'), 'no refresh after a refused save');

  page.node('marketProviderSelect').value = 'zerodha_mcp';
  await page.node('switchProviderBtn').fire('click');
  await page.settle();
  const zMsg = page.node('zerodhaStatusMsg');
  assert.match(zMsg.textContent, /^Zerodha Kite MCP is not connected/);
  assert.strictEqual(zMsg.className, 'form-status err');
  assert.strictEqual(page.node('marketProviderSelect').value, 'upstox', 'dropdown put back to the active provider');
});
