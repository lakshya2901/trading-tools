'use strict';
/**
 * Dec 24, 2026, minute by minute, through Trade Easy Flow's OWN code: a private instance of the service with its clock set to each
 * minute is fed that minute's 1-minute candle of every F&O stock (the dashboard's own saved tape, data/live-candles/2026-12-24.json),
 * prices and volume as of that minute, and the near + next month futures OI as of that minute (Groww). Its own poll round ranks the
 * stocks, and its own dashboard snapshot gives the listed stocks, their order-block levels, and (pass "full") the option picks from
 * option chains rebuilt as of that minute from Groww's 1-minute option candles with OI. Nothing after a minute is visible at it.
 *
 *   node replay.js scan    -> need.json (option strikes to download) + listed.json
 *   node replay.js full    -> purple.json (every minute a stock was purple) + trades.json + the day's result
 *
 * Purple = an option on the stock passes setup, liquidity and reward >= 1:1 (op.trade). A trade is taken at the FIRST purple minute of
 * each stock and expiry: bought at that minute's close + 0.5 %, sold - 0.5 % at the exit; brokerage, STT, exchange, SEBI, stamp, GST.
 * Liquidity: Groww has no bid / ask history, so a contract that traded in the last 15 minutes counts as liquid with a 1 % spread.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const MODE = process.argv[2] || 'scan';
const DAY = '2026-12-24';
const PREV = '2026-12-23';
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
const GW = path.join(__dirname, 'gw');
const EXP = { near: { iso: '2026-12-29', code: '29Dec26', ms: Date.parse('2026-12-29T15:30:00+05:30') }, next: { iso: '2027-01-25', code: '25Jan27', ms: Date.parse('2027-01-25T15:30:00+05:30') } };
const SLIP = 0.005;

// ---- the tape (what the dashboard saw) and yesterday's close
const tape = JSON.parse(fs.readFileSync(`${ROOT}/data/live-candles/${DAY}.json`, 'utf8')).symbols;
const prevTape = JSON.parse(fs.readFileSync(`${ROOT}/data/live-candles/${PREV}.json`, 'utf8')).symbols;
const FNO = require(`${ROOT}/src/market/fno-sectors.json`);
const SYMS = Object.keys(FNO).filter(s => tape[s]?.bars?.length >= 300 && prevTape[s]?.bars?.length);
const barsOf = s => { const m = new Map(); for (const b of tape[s].bars) m.set(b[0], b); return m; };
const BARS = new Map(SYMS.map(s => [s, barsOf(s)]));
const PREVCLOSE = new Map(SYMS.map(s => { const b = prevTape[s].bars; return [s, b[b.length - 1][4]]; }));

// ---- Groww minute candles: [isoTime, o, h, l, c, v, oi]
const gwCache = new Map();
function gw(sym) {
  if (gwCache.has(sym)) return gwCache.get(sym);
  const f = path.join(GW, sym.replace('/', '_') + '.json');
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { rows = null; }
  const out = rows ? rows.map(r => ({ ms: Date.parse(`${r[0]}+05:30`), day: r[0].slice(0, 10), o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] || 0, oi: r[6] })) : null;
  gwCache.set(sym, out);
  return out;
}
const lastAt = (rows, ms) => { let x = null; for (const r of rows) { if (r.ms <= ms) x = r; else break; } return x; };
function futAt(sym, ms) {
  let oi = 0, prev = 0, n = 0;
  for (const e of Object.values(EXP)) {
    const rows = gw(`NSE-${sym}-${e.code}-FUT`);
    if (!rows || !rows.length) continue;
    const today = rows.filter(r => r.day === DAY);
    const y = rows.filter(r => r.day === PREV);
    const now = lastAt(today, ms);
    if (!now || !y.length || !(now.oi > 0)) continue;
    oi += now.oi; prev += y[y.length - 1].oi; n++;
  }
  return n ? { oi, prevOi: prev, ts: ms, contracts: [] } : null;
}

// ---- lot sizes and strikes (Angel One's public instrument list)
const master = JSON.parse(fs.readFileSync('/tmp/angel-master.json', 'utf8'));
const LOT = new Map();
const STRIKES = new Map(); // `${sym}|${iso}` -> sorted strikes
const isoOf = s => { const m = /^(\d{2})([A-Z]{3})(\d{4})$/.exec(s); const mo = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' }[m[2]]; return `${m[3]}-${mo}-${m[1]}`; };
for (const r of master) {
  if (r.exch_seg !== 'NFO' || r.instrumenttype !== 'OPTSTK') continue;
  const iso = isoOf(r.expiry);
  if (iso !== EXP.near.iso && iso !== EXP.next.iso) continue;
  LOT.set(r.name, Number(r.lotsize));
  const k = `${r.name}|${iso}`;
  const l = STRIKES.get(k) || new Set(); l.add(Number(r.strike) / 100); STRIKES.set(k, l);
}
for (const [k, v] of STRIKES) STRIKES.set(k, [...v].sort((a, b) => a - b));

function chainAt(sym, slot, ltp, ms) {
  const e = EXP[slot];
  const ks = STRIKES.get(`${sym}|${e.iso}`) || [];
  if (!ks.length) return null;
  const ai = ks.reduce((b, k, i) => (Math.abs(k - ltp) < Math.abs(ks[b] - ltp) ? i : b), 0);
  const use = ks.slice(Math.max(0, ai - 5), ai + 6);
  const leg = (k, t) => {
    const rows = gw(`NSE-${sym}-${e.code}-${k}-${t}`);
    if (!rows || !rows.length) return null;
    const today = rows.filter(r => r.day === DAY && r.ms <= ms);
    const y = rows.filter(r => r.day === PREV);
    const now = today[today.length - 1];
    if (!now || !(now.c > 0)) return null;
    const traded = today.slice(-15).some(r => r.v > 0);
    return { sym: `${sym} ${k} ${t}`, ltp: now.c, bid: traded ? now.c * (1 - SLIP) : null, ask: traded ? now.c * (1 + SLIP) : null, oi: now.oi || 0, prevOi: y.length ? y[y.length - 1].oi : null, vol: today.reduce((a, r) => a + r.v, 0), iv: null, delta: null };
  };
  const strikes = use.map(k => ({ strike: k, ce: leg(k, 'CE'), pe: leg(k, 'PE') }));
  if (!strikes.some(s => s.ce || s.pe)) return null;
  return { source: 'groww-replay', expiry: e.iso, expiryMs: e.ms, lot: LOT.get(sym) || null, asof: ms, day: DAY, strikes };
}

// ---- the service, as in its own tests: no network, a stand-in broker that answers with the replayed minute
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-'));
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
A.futuresBySymbol = new Map(SYMS.map(s => [s, [{ key: `NFO:${s}-N`, expiry: EXP.near.ms }, { key: `NFO:${s}-X`, expiry: EXP.next.ms }]]));
A.activeFutures = () => [];
A.liveFuturesOi = s => futAt(s, SIM.now);
let SLOT = 0;
A.fetchQuotes = async syms => {
  const out = {};
  for (const s of syms) {
    const m = BARS.get(s);
    if (!m) continue;
    let o = null, h = -Infinity, l = Infinity, v = 0, pv = 0, last = null;
    for (let i = 0; i <= SLOT; i++) {
      const b = m.get(i);
      if (!b) continue;
      if (o === null) o = b[1];
      h = Math.max(h, b[2]); l = Math.min(l, b[3]); v += b[5]; pv += ((b[2] + b[3] + b[4]) / 3) * b[5]; last = b;
    }
    if (!last) continue;
    const prev = PREVCLOSE.get(s);
    out[s] = { symbol: s, ltp: last[4], prev, chg_pct: Number((((last[4] - prev) / prev) * 100).toFixed(2)), open: o, high: h, low: l, volume: v, vwap: v ? pv / v : null, ltt: SIM.now, ts: SIM.now };
  }
  return out;
};
// futures OI reaches the stocks through the service's own path (applyLiveOi): it asks for activeFutures, so give each stock one
A.activeFutures = s => (futAt(s, SIM.now) ? [{ key: `NFO:${s}-N`, expiry: EXP.near.ms }] : []);

function costs(buy, sell, qty) {
  const tb = buy * qty, ts = sell * qty;
  const brokerage = 40, exch = 0.0003503 * (tb + ts), sebi = 1e-6 * (tb + ts), stt = 0.001 * ts, stamp = 0.00003 * tb;
  return brokerage + exch + sebi + stt + stamp + 0.18 * (brokerage + exch + sebi);
}
const hhmm = ms => new RealDate(ms + 5.5 * 3600e3).toISOString().slice(11, 16);

(async () => {
  const listed = {};
  const need = {};
  const purple = [];
  const firstPurple = new Map();
  for (let i = 0; i <= 360; i++) {        // 09:15 ... 15:15 candles
    SLOT = i;
    SIM.now = BASE + (i + 1) * 60000 - 1000; // the end of minute i: its candle is (almost) complete
    for (const s of SYMS) {
      const b = BARS.get(s).get(i);
      if (b) svc.livePaths.seed(s, [[Math.floor((BASE + i * 60000) / 1000), b[1], b[2], b[3], b[4], b[5]]], SIM.now);
    }
    if (i < 15) continue;                  // the dashboard's levels need some of the day first
    await svc.runPollCycle({});
    let snap = await svc.getOrderBlockFunnelSnapshot({ sector: 'ALL', side: 'ALL', sort: 'SETUP_SCORE' });
    const top = snap.stocks.filter(r => r.top && r.x);
    if (MODE === 'full') {
      for (const r of top) for (const slot of ['near', 'next']) {
        const ch = chainAt(r.s, slot, r.l, SIM.now);
        if (ch) svc.optionChains.set(`${r.s}|${slot}`, { chain: ch, at: SIM.now, err: null });
        else svc.optionChains.delete(`${r.s}|${slot}`);
      }
      snap = await svc.getOrderBlockFunnelSnapshot({ sector: 'ALL', side: 'ALL', sort: 'SETUP_SCORE' });
    }
    for (const r of snap.stocks.filter(x => x.top && x.x)) {
      if (r.setupScore >= 50) {
        (listed[r.s] = listed[r.s] || []).push([hhmm(SIM.now), r.g, r.l, r.setupScore]);
        for (const slot of ['near', 'next']) {
          const ks = STRIKES.get(`${r.s}|${EXP[slot].iso}`) || [];
          const ai = ks.reduce((b, k, j) => (Math.abs(k - r.l) < Math.abs(ks[b] - r.l) ? j : b), 0);
          const set = ((need[r.s] = need[r.s] || {})[EXP[slot].iso] = new Set(need[r.s]?.[EXP[slot].iso] || []));
          for (const k of ks.slice(Math.max(0, ai - 5), ai + 6)) set.add(k);
        }
      }
      for (const o of r.ops || []) {
        if (!o.trade) continue;
        purple.push({ t: hhmm(SIM.now), sym: r.s, side: r.g, ltp: r.l, slot: o.slot, opt: `${o.strike} ${o.type} ${o.exp}`, prem: o.prem, rr: o.rr, v: o.v });
        const key = `${r.s}|${o.slot}`;
        if (!firstPurple.has(key)) firstPurple.set(key, { i, ms: SIM.now, sym: r.s, side: r.g, ltp: r.l, stop: r.x.sl, target: r.x.t[0], o });
      }
    }
    if (i % 30 === 0) process.stderr.write(`${hhmm(SIM.now)}: ${snap.stocks.filter(x => x.top && x.x && x.setupScore >= 50).length} listed with setup >= 50, ${purple.length} purple minutes so far\n`);
  }

  if (MODE === 'scan') {
    const out = {};
    for (const [s, by] of Object.entries(need)) out[s] = Object.fromEntries(Object.entries(by).map(([e, set]) => [e, [...set].sort((a, b) => a - b)]));
    fs.writeFileSync(path.join(__dirname, 'need.json'), JSON.stringify(out));
    fs.writeFileSync(path.join(__dirname, 'listed.json'), JSON.stringify(listed));
    const n = Object.values(out).reduce((a, by) => a + Object.values(by).reduce((b, ks) => b + ks.length * 2, 0), 0);
    console.log(`${Object.keys(out).length} stocks were listed with setup >= 50 at some minute; ${n} option contracts to download`);
    process.exit(0);
  }

  // ---- the trades: first purple minute of each stock and expiry
  const trades = [];
  for (const p of firstPurple.values()) {
    const { o } = p;
    const rows = gw(`NSE-${p.sym}-${EXP[o.slot].code}-${o.strike}-${o.type}`).filter(r => r.day === DAY);
    const buyBar = lastAt(rows, p.ms);
    if (!buyBar) continue;
    const buy = buyBar.c * (1 + SLIP);
    const qty = o.lot || LOT.get(p.sym);
    const bars = BARS.get(p.sym);
    const bull = p.side === 'bull';
    // exit A: the stock reaches its stop or first target (the levels at entry), else 15:15
    let exitI = 360, how = 'time';
    for (let j = p.i + 1; j <= 360; j++) {
      const b = bars.get(j);
      if (!b) continue;
      if (bull ? b[3] <= p.stop : b[2] >= p.stop) { exitI = j; how = 'stop'; break; }
      if (bull ? b[2] >= p.target : b[3] <= p.target) { exitI = j; how = 'target'; break; }
    }
    const sellAt = j => { const r = lastAt(rows, BASE + (j + 1) * 60000 - 1000); return Math.max(0.05, (r ? r.c : buyBar.c) * (1 - SLIP)); };
    // exit C / D: a sell order at the price that nets +Rs 1,000 a lot after costs, placed at entry; filled the first minute the
    // option trades that high (minus the 0.5 % slippage). C also exits at the stock's stop (checked first in a minute: the
    // conservative order); D has no stop and holds to 15:15 if the profit never comes.
    let p1k = buy + 1000 / qty;
    for (let k = 0; k < 5; k++) p1k = buy + (1000 + costs(buy, p1k, qty)) / qty;
    const limitPx = p1k / (1 - SLIP); // the option must trade here for the order to fill at p1k after slippage
    const barAt = j => rows.find(r => r.ms === BASE + j * 60000);
    const takeProfit = useStop => {
      for (let j = p.i + 1; j <= 360; j++) {
        const b = bars.get(j);
        if (useStop && b && (bull ? b[3] <= p.stop : b[2] >= p.stop)) return { sell: sellAt(j), at: j, how: 'stop' };
        const ob = barAt(j);
        if (ob && ob.h >= limitPx) return { sell: p1k, at: j, how: '+1k' };
      }
      return { sell: sellAt(360), at: 360, how: '15:15' };
    };
    // exit E: +Rs 1,000 or -Rs 1,000 a lot on the option itself, whichever trades first (the loss side checked first in a minute)
    let pL = buy - 1000 / qty;
    for (let k = 0; k < 5; k++) pL = buy - (1000 - costs(buy, Math.max(0.05, pL), qty)) / qty;
    const stopPx = Math.max(0.05, pL) / (1 - SLIP);
    const bracket = (() => {
      for (let j = p.i + 1; j <= 360; j++) {
        const ob = barAt(j);
        if (!ob) continue;
        if (ob.l <= stopPx) return { sell: Math.max(0.05, Math.min(pL, ob.o * (1 - SLIP))), at: j, how: '-1k' };
        if (ob.h >= limitPx) return { sell: p1k, at: j, how: '+1k' };
      }
      return { sell: sellAt(360), at: 360, how: '15:15' };
    })();
    const tpS = takeProfit(true);
    const tpN = takeProfit(false);
    const res = (sell, label) => { const g = (sell - buy) * qty; return { [label]: Math.round(g - costs(buy, sell, qty)) }; };
    trades.push({
      time: hhmm(p.ms), sym: p.sym, side: p.side, opt: `${o.strike} ${o.type} ${o.slot === 'near' ? '29 Dec' : '25 Jan'}`, verdict: o.v, rr: o.rr,
      buy: +buy.toFixed(2), lot: qty, cost: Math.round(buy * qty), exit: `${how} ${hhmm(BASE + (exitI + 1) * 60000 - 1000)}`,
      ...res(sellAt(exitI), 'levels'), ...res(sellAt(Math.min(360, p.i + 15)), 'hold15'), ...res(sellAt(Math.min(360, p.i + 30)), 'hold30'),
      ...res(sellAt(Math.min(360, p.i + 60)), 'hold60'), ...res(sellAt(360), 'close'),
      ...res(tpS.sell, 'tp1k'), tp1kHow: `${tpS.how} ${hhmm(BASE + (tpS.at + 1) * 60000 - 1000)}`, tp1kMin: tpS.at - p.i,
      ...res(tpN.sell, 'tp1kNoStop'), tp1kNoStopHow: `${tpN.how} ${hhmm(BASE + (tpN.at + 1) * 60000 - 1000)}`, tp1kNoStopMin: tpN.at - p.i,
      need: +limitPx.toFixed(2),
      ...res(bracket.sell, 'br1k'), br1kHow: `${bracket.how} ${hhmm(BASE + (bracket.at + 1) * 60000 - 1000)}`, br1kMin: bracket.at - p.i,
    });
  }
  trades.sort((a, b) => a.time.localeCompare(b.time));
  fs.writeFileSync(path.join(__dirname, 'purple.json'), JSON.stringify(purple));
  fs.writeFileSync(path.join(__dirname, 'trades.json'), JSON.stringify(trades, null, 1));
  console.log(`Dec 24: ${purple.length} purple stock-minutes; ${trades.length} trades (first purple of each stock and expiry), 1 lot each`);
  if (trades.length) {
    console.table(trades.map(t => ({ time: t.time, stock: t.sym, side: t.side, option: t.opt, verdict: t.verdict, 'R:R': t.rr, buy: t.buy, lot: t.lot, cost: t.cost, exit: t.exit, 'P&L levels': t.levels, '15 min': t.hold15, '30 min': t.hold30, '60 min': t.hold60, '15:15': t.close })));
    const sum = k => trades.reduce((a, t) => a + t[k], 0);
    const win = k => trades.filter(t => t[k] > 0).length;
    console.table(trades.map(t => ({ time: t.time, stock: t.sym, option: t.opt, buy: t.buy, 'sell order at': t.need, lot: t.lot, '+1k with stop': `${t.tp1k} (${t.tp1kHow}, ${t.tp1kMin} min)`, '+1k, no stop': `${t.tp1kNoStop} (${t.tp1kNoStopHow}, ${t.tp1kNoStopMin} min)` })));
    console.table(trades.map(t => ({ time: t.time, stock: t.sym, option: t.opt, '+1k / -1k bracket': `${t.br1k} (${t.br1kHow}, ${t.br1kMin} min)` })));
    for (const [k, label] of [['br1k', 'out at +Rs 1,000 or -Rs 1,000 on the option, else 15:15'], ['tp1k', 'take +Rs 1,000, else the stock stop, else 15:15'], ['tp1kNoStop', 'take +Rs 1,000, no stop, else 15:15'], ['levels', 'exit at the stock stop / first target (else 15:15)'], ['hold15', 'exit after 15 minutes'], ['hold30', 'exit after 30 minutes'], ['hold60', 'exit after 60 minutes'], ['close', 'hold to 15:15']])
      console.log(`${label.padEnd(52)} day P&L ₹${sum(k).toLocaleString('en-IN').padStart(9)}  (${win(k)} of ${trades.length} trades won)`);
    console.log(`capital: ₹${trades.reduce((a, t) => a + t.cost, 0).toLocaleString('en-IN')} if every trade is held at once (1 lot each)`);
  }
  process.exit(0);
})().catch(e => { console.error('error', e.stack || e.message); process.exit(1); });
