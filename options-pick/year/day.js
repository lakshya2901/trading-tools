'use strict';
/**
 * Pass 1 for one trading day: Trade Easy Flow's own code (ranking, order blocks, levels, setup score), run minute by minute on that
 * day's Groww minute candles and futures OI, with the clock set to each minute. Records every minute a stock was listed on the
 * order-block chain (top 20 a side, with levels) with a setup score >= 50: that is the part of "purple" that needs no option data.
 *
 *   node day.js 2026-03-12    ->  signals/2026-03-12.json  { day, rec: [[minute, symbol, side(1 bull / -1 bear), ltp, stop, target1, setupScore, niftyPctVsPrevClose], ...] }
 * Minutes 15..315 (09:30..14:30). Nothing after a minute is visible to the code at that minute.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const DAY = process.argv[2];
const BASE = Date.parse(`${DAY}T09:15:00+05:30`);
const SIM = { now: BASE };
const RealDate = Date;
class FakeDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(SIM.now); }
  static now() { return SIM.now; }
}
global.Date = FakeDate;

const ROOT = '/Users/lbabel/trading/tredye-noti';
const { TredyeFlowService } = require(`${ROOT}/src/service/flow-service`);
const FNO = require(`${ROOT}/src/market/fno-sectors.json`);
const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'days', `${DAY}.json`), 'utf8'));
const SYMS = Object.keys(data.stocks).filter(s => FNO[s]);
const D = data.stocks;
const NIFTY = data.nifty;

// ---- the stand-in broker: answers with the replayed minute
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yr-'));
const svc = new TredyeFlowService({
  dryRun: true,
  dbPath: path.join(tmp, 'flow.db'),
  envPath: path.join(tmp, 'none.env'),
  marketProvider: 'angel',
  angel: { apiKey: '', clientCode: '', mpin: '', totpSecret: '', sessionFile: path.join(tmp, 's.json'), instrumentsFile: path.join(tmp, 'i.json') },
});
svc.broadcast = () => {};
svc.client.hasCredentials = () => true;
svc.client.fetchOrderFlow = async () => { const e = new Error('Not signed in to the cloud order-flow feed (HTTP 401)'); e.status = 401; throw e; };
svc.client.fetchOrderFlowShard = async () => null;
svc.seedLivePaths = async () => {};
svc.seedFuturesOi = async () => {};
svc.prioritizeSeed = () => {};
svc.saveLivePaths = () => {};
svc.optionStep = async () => {};
const A = svc.angel;
A.isConnected = () => true;
A.ensureSession = async () => true;
A.ensureInstruments = async () => {};
A.startWebSocket = async () => true;
A.wsConnected = true;
A.instrumentBySymbol = new Map(SYMS.map(s => [s, { sym: s, key: `NSE:${s}`, instrumentToken: s, exchangeToken: s, name: FNO[s].name }]));
A.futuresBySymbol = new Map(SYMS.map(s => [s, [{ key: `NFO:${s}-N`, expiry: BASE + 86400000 }, { key: `NFO:${s}-X`, expiry: BASE + 40 * 86400000 }]]));
A.activeFutures = s => (D[s].fut ? [{ key: `NFO:${s}-N`, expiry: BASE + 86400000 }] : []);

let SLOT = 0;
const acc = new Map(SYMS.map(s => [s, { o: null, h: -Infinity, l: Infinity, v: 0, pv: 0, last: null }]));
function advance(i) { // fold minute i into each stock's day-so-far
  for (const s of SYMS) {
    const d = D[s];
    if (d.c[i] === null || d.c[i] === undefined) continue;
    const a = acc.get(s);
    if (a.o === null) a.o = d.o[i];
    a.h = Math.max(a.h, d.h[i]); a.l = Math.min(a.l, d.l[i]);
    const v = d.v[i] || 0;
    a.v += v; a.pv += ((d.h[i] + d.l[i] + d.c[i]) / 3) * v; a.last = d.c[i];
  }
}
A.fetchQuotes = async syms => {
  const out = {};
  for (const s of syms) {
    const a = acc.get(s);
    if (!a || a.last === null) continue;
    const prev = D[s].prev;
    out[s] = { symbol: s, ltp: a.last, prev, chg_pct: Number((((a.last - prev) / prev) * 100).toFixed(2)), open: a.o, high: a.h, low: a.l, volume: a.v, vwap: a.v ? a.pv / a.v : null, ltt: SIM.now, ts: SIM.now };
  }
  return out;
};
A.liveFuturesOi = s => {
  const f = D[s].fut;
  if (!f) return null;
  let oi = 0, prev = 0, n = 0;
  for (const r of ['n', 'x']) {
    const c = f[r];
    if (!c) continue;
    const v = c.oi[SLOT];
    if (v === null || v === undefined || !(v > 0) || !(c.prev > 0)) continue;
    oi += v; prev += c.prev; n++;
  }
  return n ? { oi, prevOi: prev, ts: SIM.now, contracts: [] } : null;
};

(async () => {
  const rec = [];
  const hhmm = ms => new RealDate(ms + 5.5 * 3600e3).toISOString().slice(11, 16);
  for (let i = 0; i <= 315; i++) {
    SLOT = i;
    SIM.now = BASE + (i + 1) * 60000 - 1000;
    advance(i);
    for (const s of SYMS) {
      const d = D[s];
      if (d.c[i] !== null && d.c[i] !== undefined) svc.livePaths.seed(s, [[Math.floor((BASE + i * 60000) / 1000), d.o[i], d.h[i], d.l[i], d.c[i], d.v[i] || 0]], SIM.now);
    }
    if (i < 15) continue;
    await svc.runPollCycle({});
    const snap = await svc.getOrderBlockFunnelSnapshot({ sector: 'ALL', side: 'ALL', sort: 'SETUP_SCORE' });
    const np = NIFTY && NIFTY.prev && NIFTY.c[i] ? Number((((NIFTY.c[i] - NIFTY.prev) / NIFTY.prev) * 100).toFixed(3)) : null;
    for (const r of snap.stocks) {
      if (!r.top || !r.x || !(r.setupScore >= 50)) continue;
      rec.push([i, r.s, r.g === 'bull' ? 1 : -1, r.l, r.x.sl, r.x.t[0], r.setupScore, np]);
    }
  }
  fs.mkdirSync(path.join(__dirname, 'signals'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'signals', `${DAY}.json`), JSON.stringify({ day: DAY, stocks: SYMS.length, rec }));
  console.log(`${DAY}: ${SYMS.length} stocks, ${rec.length} listed (setup >= 50) stock-minutes`);
  process.exit(0);
})().catch(e => { console.error(DAY, 'error', e.stack || e.message); process.exit(1); });
