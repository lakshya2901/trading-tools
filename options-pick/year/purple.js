'use strict';
/**
 * Pass 2: from pass 1's signals (signals/*.json) and the downloaded option candles, decide when each stock was PURPLE and trade it.
 *
 *  purple  the dashboard's own pickOption() on the near-expiry chain (ATM +/- 1 strike) rebuilt from that minute's option prices: setup score >= 50 (pass 1),
 *          the picked option liquid (traded in the last 15 minutes; spread assumed 1 %; open interest >= 5 lots) and reward >= 1:1 at the
 *          option's price at the stock's stop and first target. First purple minute of each stock on each day, 09:30-14:30.
 *  trade   one lot of the first out-of-the-money option on the stock's side (call above the price for a bullish signal, put below it for a
 *          bearish one), near expiry, bought at that minute's close + 0.5 %; exit on the option's own price net of costs: out at -Rs `stop`,
 *          take +Rs `target`, whichever trades first (loss side first within a minute), else 15:15.
 *  nifty   Nifty's change from yesterday's close at the signal minute is stored with each trade, so the lists can be split by regime.
 *
 *   node purple.js            all days in signals/ -> trades.json
 */
const fs = require('fs');
const path = require('path');
const ROOT = '/Users/lbabel/trading/tredye-noti';
const { pickOption } = require(`${ROOT}/src/engine/option-pick`);

const HERE = __dirname;
const GW = path.join(HERE, 'gw');
const SLIP = 0.005;
const EXP = JSON.parse(fs.readFileSync(path.join(GW, 'meta', 'expiries.json'), 'utf8')).filter(e => e >= '2025-12-22');
const LOT = new Map();
for (const r of JSON.parse(fs.readFileSync('/tmp/angel-master.json', 'utf8'))) if (r.exch_seg === 'NFO' && r.instrumenttype === 'OPTSTK') LOT.set(r.name, Number(r.lotsize));
const code = e => { const d = new Date(`${e}T00:00:00Z`); return `${String(d.getUTCDate()).padStart(2, '0')}${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]}${String(d.getUTCFullYear()).slice(2)}`; };
const near = day => EXP.find(e => e >= day) || null;
const fmt = k => String(+k);

// ---- one contract, one day: minute-indexed arrays
const contractCache = new Map();
function contractRows(name) {
  if (contractCache.has(name)) return contractCache.get(name);
  const dir = path.join(GW, 'opt');
  let rows = [];
  try { for (const f of fs.readdirSync(dir).filter(x => x.startsWith(name + '__'))) rows = rows.concat(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch { /* none */ }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  contractCache.set(name, rows.length ? rows : null);
  if (contractCache.size > 400) contractCache.delete(contractCache.keys().next().value);
  return rows.length ? rows : null;
}
function dayArrays(name, day) {
  const rows = contractRows(name);
  if (!rows) return null;
  const o = new Array(375).fill(null), h = o.slice(), l = o.slice(), c = o.slice(), v = new Array(375).fill(0), oi = o.slice();
  let any = false, prevOi = null;
  for (const r of rows) {
    const d = r[0].slice(0, 10);
    if (d < day) { if (r[6] !== null && r[6] !== undefined) prevOi = r[6]; continue; }
    if (d > day) break;
    const m = Number(r[0].slice(11, 13)) * 60 + Number(r[0].slice(14, 16)) - 555;
    if (m < 0 || m > 374) continue;
    o[m] = r[1]; h[m] = r[2]; l[m] = r[3]; c[m] = r[4]; v[m] = r[5] || 0; oi[m] = r[6]; any = true;
  }
  if (!any) return null;
  // forward-filled close and OI; whether it traded in the last 15 minutes; the day's volume so far
  const cf = [], of = [], tr = [], cv = [];
  let lc = null, lo = null, cum = 0;
  for (let m = 0; m < 375; m++) {
    if (c[m] !== null) lc = c[m];
    if (oi[m] !== null && oi[m] !== undefined) lo = oi[m];
    cum += v[m];
    cf.push(lc); of.push(lo); cv.push(cum);
    let t = false;
    for (let q = Math.max(0, m - 14); q <= m; q++) if (v[q] > 0) { t = true; break; }
    tr.push(t);
  }
  return { o, h, l, c, v, cf, of, tr, cv, prevOi };
}

function costs(buy, sell, qty) {
  const tb = buy * qty, ts = sell * qty;
  const brokerage = 40, exch = 0.0003503 * (tb + ts), sebi = 1e-6 * (tb + ts), stt = 0.001 * ts, stamp = 0.00003 * tb;
  return brokerage + exch + sebi + stt + stamp + 0.18 * (brokerage + exch + sebi);
}

function simulate(A, m0, qty, stop, target) {
  const buy = A.cf[m0] * (1 + SLIP);
  let pT = buy + target / qty;
  for (let n = 0; n < 6; n++) pT = buy + (target + costs(buy, pT, qty)) / qty;
  let pS = buy - stop / qty;
  for (let n = 0; n < 6; n++) pS = buy - (stop - costs(buy, Math.max(0.05, pS), qty)) / qty;
  pS = Math.max(0.05, pS);
  const limitPx = pT / (1 - SLIP), stopPx = pS / (1 - SLIP);
  let sell = null, how = '15:15', at = 359;
  for (let m = m0 + 1; m <= 360; m++) {
    if (A.c[m] === null) continue;
    if (A.l[m] <= stopPx) { sell = Math.max(0.05, Math.min(pS, A.o[m] * (1 - SLIP))); how = 'stop'; at = m; break; }
    if (target && A.h[m] >= limitPx) { sell = pT; how = 'target'; at = m; break; }
  }
  if (sell === null) { sell = Math.max(0.05, (A.cf[360] || A.cf[m0]) * (1 - SLIP)); at = 360; }
  return { net: Math.round((sell - buy) * qty - costs(buy, sell, qty)), how, mins: at - m0 };
}

const DEC_FROM = process.env.DEC_FROM || '';          // December series: only days from this date (the day after the previous expiry)
const ALLNIFTY = process.env.ALLNIFTY === '1';         // keep bullish signals on Nifty-down days too
const PUTS_ONLY = process.env.PUTS_ONLY === '1';       // buy a put on every purple stock, whichever way its signal points
const ALL_STOCKS = process.env.ALL_STOCKS === '1';
const OUTFILE = process.env.OUT || 'trades.json';
const TOPN = Number(process.env.TOPN || 80);   // the first N stocks of liquid.json (most liquid first): those whose option files are complete
const UNIVERSE = new Set(process.env.UNIVERSE_FILE ? JSON.parse(fs.readFileSync(process.env.UNIVERSE_FILE, 'utf8')) : JSON.parse(fs.readFileSync(path.join(HERE, 'liquid.json'), 'utf8')).slice(0, TOPN));
/**
 * The quick exit: after the buy, watch the option's closing price minute by minute. A "move" is a change of `step` from the last
 * reference price (the buy minute's close at first; the reference follows each move up). Two moves up: sell. One move back (a step
 * below the reference): sell. A minute with no trade is no move. Else 15:15. Sold at that minute's close - 0.5 %.
 */
function scalp(A, m0, qty, stepOf) {
  const c0 = A.cf[m0];
  const step = stepOf(c0);
  const buy = c0 * (1 + SLIP);
  let ref = c0, ups = 0, sell = null, how = '15:15', at = 360;
  for (let m = m0 + 1; m <= 360; m++) {
    if (A.c[m] === null) continue;
    const c = A.c[m];
    if (c >= ref + step - 1e-9) {
      ups++; ref = c;
      if (ups >= 2) { sell = c * (1 - SLIP); how = '2 up'; at = m; break; }
    } else if (c <= ref - step + 1e-9) { sell = Math.max(0.05, c * (1 - SLIP)); how = '1 back'; at = m; break; }
  }
  if (sell === null) { sell = Math.max(0.05, (A.cf[360] || c0) * (1 - SLIP)); at = 360; }
  return { net: Math.round((sell - buy) * qty - costs(buy, sell, qty)), how, mins: at - m0, step: +step.toFixed(2) };
}

/**
 * The trailing exit, on the option's own 1-minute prices, in net rupees (after costs and 0.5 % slippage), per lot:
 *   hard stop    sell at -`stop`
 *   trail        once the best price reached (the minute's high) is worth +`act`, the stop follows it, always `trail` below the peak
 *                (so it is at least break-even, and there is no fixed target: a winner is left to run until it gives `trail` back)
 *   get out      once a minute has dipped to -`arm` the trade is "losing": a sell order sits at -`rec`; it fills the first minute the
 *                price bounces back up to it (so a loser leaves near flat instead of at the full stop). It is dropped if the trade then
 *                turns into a winner (reaches +`act`).
 * Inside one minute the bad side is assumed first (the stop before a bounce or a new peak). Else 15:15.
 */
function trailExit(A, m0, qty, P) {
  const c0 = A.cf[m0];
  const buy = c0 * (1 + SLIP);
  const netAtSale = p => (p - buy) * qty - costs(buy, p, qty);
  const saleForNet = net => { let p = buy + net / qty; for (let n = 0; n < 8; n++) p = buy + (net + costs(buy, Math.max(0.05, p), qty)) / qty; return Math.max(0.05, p); };
  const candleFor = net => saleForNet(net) / (1 - SLIP);   // the option must trade here for a sale at that net price
  let stopNet = -P.stop, trailOn = false, armed = false, peakNet = -Infinity;
  let stopCandle = candleFor(stopNet);
  const recCandle = candleFor(-P.rec), armCandle = candleFor(-P.arm);
  let sell = null, how = '15:15', at = 360;
  for (let m = m0 + 1; m <= 360; m++) {
    if (A.c[m] === null) continue;
    if (A.l[m] <= stopCandle) { sell = Math.max(0.05, Math.min(saleForNet(stopNet), A.o[m] * (1 - SLIP))); how = trailOn ? 'trail' : 'stop'; at = m; break; }
    if (armed && !trailOn && A.h[m] >= recCandle) { sell = saleForNet(-P.rec); how = 'bounce'; at = m; break; }
    peakNet = Math.max(peakNet, netAtSale(A.h[m] * (1 - SLIP)));
    if (!trailOn && peakNet >= P.act) { trailOn = true; armed = false; }
    if (trailOn) { stopNet = Math.max(stopNet, peakNet - P.trail); stopCandle = candleFor(stopNet); }
    else if (A.l[m] <= armCandle) armed = true;
  }
  if (sell === null) sell = Math.max(0.05, (A.cf[360] || c0) * (1 - SLIP));
  return { net: Math.round(netAtSale(sell)), how, mins: at - m0, peak: Math.round(Math.max(peakNet, -9999)) };
}
const TRAIL = { trail_a: { stop: 500, act: 300, trail: 300, arm: 250, rec: 100 }, trail_b: { stop: 300, act: 200, trail: 200, arm: 150, rec: 50 }, trail_c: { stop: 700, act: 500, trail: 500, arm: 400, rec: 200 },
  trail_d: { stop: 500, act: 300, trail: 300, arm: 1e9, rec: 100 } };   // d: the main trail with no early 'get out near flat' order

const days = fs.readdirSync(path.join(HERE, 'signals')).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort();
const trades = [];
const skips = {};
const skip = (why) => { skips[why] = (skips[why] || 0) + 1; };
let purpleStockDays = 0, signalStockDays = 0;

for (const day of days) {
  if (day < (DEC_FROM || '0')) continue;
  const sig = JSON.parse(fs.readFileSync(path.join(HERE, 'signals', `${day}.json`), 'utf8'));
  const e = near(day);
  if (!e) continue;
  const cd = code(e);
  const expiryMs = Date.parse(`${e}T15:30:00+05:30`);
  const BASE = Date.parse(`${day}T09:15:00+05:30`);
  let strikesOf = {};
  const groups = new Map();
  for (const r of sig.rec) { if (!ALL_STOCKS && !UNIVERSE.has(r[1])) continue; if (!ALLNIFTY && r[2] === 1 && !(r[7] !== null && r[7] > 0)) continue; const k = `${r[1]}|${r[2]}`; (groups.get(k) || groups.set(k, []).get(k)).push(r); }
  for (const [key, recs] of groups) {
    const [sym, sideS] = key.split('|');
    const side = Number(sideS), isBull = side === 1, typ = isBull ? 'CE' : 'PE';
    signalStockDays++;
    let ks;
    try { ks = JSON.parse(fs.readFileSync(path.join(GW, 'meta', `contracts_${sym}_${e}.json`), 'utf8')); } catch { skip('no strike list'); continue; }
    const lot = LOT.get(sym);
    if (!lot) { skip('no lot size'); continue; }
    recs.sort((a, b) => a[0] - b[0]);
    let hit = null;
    for (const r of recs) {
      const [m, , , ltp, stop, target, setup, np] = r;
      const ai = ks.reduce((b, k, i) => (Math.abs(k - ltp) < Math.abs(ks[b] - ltp) ? i : b), 0);
      const use = ks.slice(Math.max(0, ai - 1), ai + 2);   // ATM +/- 1 strike, as downloaded
      const strikes = [];
      for (const k of use) {
        const A = dayArrays(`NSE-${sym}-${cd}-${fmt(k)}-${typ}`, day);
        let leg = null;
        if (A && A.cf[m] > 0) {
          const traded = A.tr[m];
          leg = { sym: `${sym} ${k} ${typ}`, ltp: A.cf[m], bid: traded ? A.cf[m] * (1 - SLIP) : null, ask: traded ? A.cf[m] * (1 + SLIP) : null, oi: A.of[m] || 0, prevOi: A.prevOi, vol: A.cv[m], iv: null, delta: null };
        }
        strikes.push({ strike: k, ce: isBull ? leg : null, pe: isBull ? null : leg });
      }
      const nowMs = BASE + (m + 1) * 60000 - 1000;
      const chain = { source: 'groww', expiry: e, expiryMs, lot, asof: nowMs, day, strikes };
      let op = null;
      try { op = pickOption({ isBull, ltp, stop, target, setupScore: setup, buildup: null, vp: null }, chain, nowMs); } catch { /* unreadable chain */ }
      if (op && op.trade) { hit = { r, op }; break; }
    }
    if (!hit) continue;
    purpleStockDays++;
    const [m, , , ltp, stop, target, setup, np] = hit.r;
    // the trade: first out-of-the-money strike
    const ttyp = PUTS_ONLY ? 'PE' : typ;                                   // the type bought
    const k = (ttyp === 'CE') ? ks.find(x => x > ltp) : [...ks].reverse().find(x => x < ltp);   // first strike out of the money
    if (!k) { skip('no strike beyond the price'); continue; }
    const A = dayArrays(`NSE-${sym}-${cd}-${fmt(k)}-${ttyp}`, day);
    if (!A || !(A.cf[m] > 0)) { skip('OTM option has no price'); continue; }
    if (!A.tr[m]) { skip('OTM option had not traded in 15 minutes'); continue; }
    const buy = A.cf[m] * (1 + SLIP);
    const res = {
      r500_1000: simulate(A, m, lot, 500, 1000), r500_1500: simulate(A, m, lot, 500, 1500), r500_2000: simulate(A, m, lot, 500, 2000),
      r500_none: simulate(A, m, lot, 500, 0), r1000_1000: simulate(A, m, lot, 1000, 1000),
      trail_a: trailExit(A, m, lot, TRAIL.trail_a), trail_b: trailExit(A, m, lot, TRAIL.trail_b), trail_c: trailExit(A, m, lot, TRAIL.trail_c), trail_d: trailExit(A, m, lot, TRAIL.trail_d),
      scalp_tick: scalp(A, m, lot, () => 0.05), scalp_pct: scalp(A, m, lot, p => Math.max(0.05, Math.round(0.01 * p / 0.05) * 0.05)),
    };
    trades.push({ day, sym, side: isBullOf(side) ? 'bull' : 'bear', min: m, time: new Date(BASE + m * 60000 + 5.5 * 3600e3).toISOString().slice(11, 16), np,
      ltp, pick: `${hit.op.strike} ${hit.op.type}`, opt: `${k} ${ttyp}`, buy: +buy.toFixed(2), lot, cost: Math.round(buy * lot), stopTicks: +((500 / lot) / 0.05).toFixed(1), dte: Math.round((expiryMs - nowOf(BASE, m)) / 86400000), ...flat(res) });
  }
}
function isBullOf(s) { return s === 1; }
function nowOf(base, m) { return base + (m + 1) * 60000 - 1000; }
function flat(res) { const o = {}; for (const [k, v] of Object.entries(res)) { o[k] = v.net; o[k + '_how'] = v.how; o[k + '_mins'] = v.mins; if (v.peak !== undefined) o[k + '_peak'] = v.peak; } return o; }

fs.writeFileSync(path.join(HERE, OUTFILE), JSON.stringify(trades));
console.log(`${days.length} days | ${signalStockDays} stock-days listed with setup >= 50 | ${purpleStockDays} turned purple | ${trades.length} traded`);
console.log('skipped:', JSON.stringify(skips));
