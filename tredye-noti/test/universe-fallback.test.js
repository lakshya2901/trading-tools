'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TredyeFlowService } = require('../src/service/flow-service');
const { TredyeClient } = require('../src/tredye/client');
const { createSampleDataset } = require('../data/sample-fixture');

const notSignedIn = () => Object.assign(new Error('Not signed in to Tredye (HTTP 401).'), { status: 401 });

// a service with no network: Tredye answers with `tredye()`, and the broker (Upstox) lists
// `futures` and quotes every stock at 100 with VWAP 101 and 200,000 shares traded
function makeService(t, { tredye, connected = true, futures = ['RELIANCE', 'TCS', 'APARINDS', 'ZZTEST'] } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-universe-'));
  const svc = new TredyeFlowService({
    dryRun: true,
    dbPath: path.join(tmp, 'flow.db'),
    envPath: path.join(tmp, 'none.env'),
    marketProvider: 'upstox',
    upstox: { tokenFile: path.join(tmp, 'up-token.json'), instrumentsFile: path.join(tmp, 'up-instr.json') },
  });
  t.after(() => {
    svc.store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  svc.client.hasCredentials = () => true;
  svc.client.fetchOrderFlow = async () => tredye();
  svc.client.fetchOrderFlowShard = async () => null;
  svc.seedLivePaths = async () => {};
  svc.seedFuturesOi = async () => {};
  const up = svc.upstox;
  const broker = { connected, quoted: 0 };
  up.isConnected = () => broker.connected;
  up.ensureInstruments = async () => {};
  up.futuresBySymbol = new Map(futures.map(s => [s, []]));
  up.instrumentBySymbol = new Map(futures.map(s => [s, { sym: s, name: `${s} LTD`, exchangeToken: '1' }]));
  up.getInstrumentKey = sym => (up.futuresBySymbol.has(sym) ? `NSE_EQ|${sym}` : null);
  up.fetchQuotes = async syms => {
    broker.quoted += 1;
    return Object.fromEntries(syms.map(s => [s, { ltp: 100, prev: 99, vwap: 101, volume: 200000 }]));
  };
  up.fetchOneDayCandlesBatch = async () => new Map();
  return { svc, broker };
}

test('no Tredye list: the broker lists every F&O stock, named and sectored, priced live', async t => {
  const { svc } = makeService(t, { tredye: async () => { throw notSignedIn(); } });
  await svc.runPollCycle();

  const st = svc.getPublicState();
  assert.strictEqual(st.universeSource, 'BROKER');
  assert.match(st.universeNote, /^All 4 F&O stocks from Upstox: the cloud order-flow list is unavailable \(Not signed in/);
  assert.strictEqual(svc.state.sourceMode, 'UPSTOX_LIVE');
  assert.strictEqual(svc.state.authStatus, 'AUTH_ERROR');
  assert.deepStrictEqual([...svc.state.stocksBySymbol.keys()], ['APARINDS', 'RELIANCE', 'TCS', 'ZZTEST']);
  const rel = svc.state.stocksBySymbol.get('RELIANCE');
  assert.strictEqual(rel.name, 'Reliance Industries Limited');
  assert.strictEqual(rel.sector, 'Oil & gas');
  assert.strictEqual(svc.state.stocksBySymbol.get('APARINDS').sector, 'Cap goods');
  // a stock the bundled list does not know: the broker's name, sector Other
  assert.strictEqual(svc.state.stocksBySymbol.get('ZZTEST').name, 'ZZTEST LTD');
  assert.strictEqual(svc.state.stocksBySymbol.get('ZZTEST').sector, 'Other');
  assert.strictEqual(rel.ltp, 100);
  assert.strictEqual(rel.tv, 2, '200,000 × ₹101 ≈ ₹2 crore');
  // no Tredye timestamp, so nothing on the page is dated to an old Tredye feed
  assert.strictEqual(svc.state.orderflowMeta.asof, null);
  assert.strictEqual(st.universe.length, 4);

  const snap = await svc.getOrderBlockFunnelSnapshot();
  assert.strictEqual(snap.meta.universe.source, 'BROKER');
  assert.strictEqual(snap.meta.flowAsof, null);
  assert.strictEqual(snap.stocks.length, 4);

  // the next poll keeps each stock's object, so values set between polls (live ticks) carry over
  rel.ltt = 1797300000000;
  await svc.runPollCycle();
  assert.strictEqual(svc.state.stocksBySymbol.get('RELIANCE'), rel);
  assert.strictEqual(rel.ltt, 1797300000000);
});

test('the 10-stock sample is only a stand-in: labelled as such, and replaced once a broker connects', async t => {
  const { svc, broker } = makeService(t, { tredye: async () => { throw notSignedIn(); }, connected: false });
  await svc.runPollCycle();
  assert.strictEqual(svc.state.universeSource, 'SAMPLE');
  assert.strictEqual(svc.state.sourceMode, 'DEMO_FALLBACK');
  assert.strictEqual(svc.state.stocksBySymbol.size, createSampleDataset().orderflow.stocks.length);
  assert.match(svc.state.universeNote, /^Showing 10 built-in sample stocks: the cloud order-flow list is unavailable \(Not signed in.*\)\. Connect Upstox or Zerodha in Settings/);
  assert.strictEqual((await svc.getOrderBlockFunnelSnapshot()).meta.universe.source, 'SAMPLE');

  // the issue: Upstox connected after the sample loaded used to keep these 10 stocks for good
  broker.connected = true;
  await svc.runPollCycle();
  assert.strictEqual(svc.state.universeSource, 'BROKER');
  assert.strictEqual(svc.state.stocksBySymbol.size, 4);
  assert.strictEqual(svc.state.sourceMode, 'UPSTOX_LIVE');
});

test('a copy of the Tredye list saved on an earlier day yields to the broker, and is labelled without one', async t => {
  const sample = createSampleDataset();
  const saved = { ...sample.orderflow, asof: Date.parse('2026-11-10T15:03:58+05:30') / 1000, fromSnapshot: true };
  const withBroker = makeService(t, { tredye: async () => saved });
  await withBroker.svc.runPollCycle();
  assert.strictEqual(withBroker.svc.state.universeSource, 'BROKER');
  assert.match(withBroker.svc.state.universeNote, /\(only a copy saved on 2026-11-10\)\.$/);
  assert.strictEqual(withBroker.svc.state.stocksBySymbol.size, 4);

  const alone = makeService(t, { tredye: async () => saved, connected: false });
  await alone.svc.runPollCycle();
  assert.strictEqual(alone.svc.state.universeSource, 'TREDYE_SNAPSHOT');
  assert.strictEqual(alone.svc.state.stocksBySymbol.size, sample.orderflow.stocks.length);
  assert.strictEqual(alone.svc.state.sourceMode, 'LIVE', 'as before');
  assert.match(alone.svc.state.universeNote, /copy saved on 2026-11-10.*Connect Upstox or Zerodha/);
});

test('a live Tredye list is used as before, and kept through a passing Tredye error', async t => {
  const sample = createSampleDataset();
  let fail = false;
  const { svc } = makeService(t, {
    tredye: async () => {
      if (fail) throw new Error('HTTP 502 fetching orderflow.json');
      return { ...sample.orderflow, asof: Math.floor(Date.now() / 1000) };
    },
  });
  await svc.runPollCycle();
  assert.strictEqual(svc.state.universeSource, 'TREDYE');
  assert.strictEqual(svc.state.universeNote, null);
  const n = svc.state.stocksBySymbol.size;
  assert.strictEqual(n, sample.orderflow.stocks.length);

  fail = true;
  await svc.runPollCycle();
  assert.strictEqual(svc.state.universeSource, 'TREDYE', 'no flip to the broker list on one bad poll');
  assert.strictEqual(svc.state.stocksBySymbol.size, n);
  assert.strictEqual(svc.state.lastError, 'HTTP 502 fetching orderflow.json');
});

test('live broker prices on the demo sample do not relabel it live', async t => {
  const { svc, broker } = makeService(t, { tredye: async () => { throw notSignedIn(); } });
  await svc.runPollCycle({ forceDemo: true });
  assert.ok(broker.quoted >= 1, 'quotes were fetched for the sample stocks');
  assert.strictEqual(svc.state.universeSource, 'SAMPLE');
  assert.strictEqual(svc.state.sourceMode, 'DEMO_REPLAY');
});

test('the Tredye client marks a list that came from its saved copy', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-snap-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sample = createSampleDataset();
  const snapshotFile = path.join(tmp, 'last-live-snapshot.json');
  fs.writeFileSync(snapshotFile, JSON.stringify({ orderflow: sample.orderflow, shards: sample.shards }));
  const c = new TredyeClient({ email: 'x', password: 'x', cookie: 'k=v', cookieFile: path.join(tmp, 'c'), snapshotFile });
  c.fetchDataFeed = async name => {
    throw new Error(`HTTP 404 fetching ${name}`);
  };
  const of = await c.fetchOrderFlow();
  assert.strictEqual(of.fromSnapshot, true);
  assert.strictEqual(of.liveError, 'HTTP 404 fetching orderflow.json');
  assert.strictEqual(of.stocks.length, sample.orderflow.stocks.length);
});
