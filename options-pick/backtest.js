'use strict';
/**
 * Would the dashboard's option picks have made money? A replay of Dec 1-22, 2026 on real option prices.
 *
 *   signals   Trade Easy Flow's own causal order-block detector (src/engine/ob-backtest.js): first touch of a fresh block,
 *             wick zone, stop half an ATR beyond it, on 3-minute candles built from Sahi's 1-minute candles
 *   checks    the dashboard's own pickOption() fed only with data up to the signal minute: today's volume profile, the
 *             near-month future's OI change vs the previous close, option OI change one strike either side of the money,
 *             reward vs risk at the option's price. (Room-to-target needs the whole chain: left unknown, as the page does.)
 *   trade     the option pickOption chooses (CE for long, PE for short, delta nearest 0.55 of the three strikes around the
 *             money, December expiry), bought at the close of the signal minute + slippage, sold when the stock reaches its
 *             stop or first target (1.45 R, the dashboard's T1 rule) or at 15:15, at that minute's close - slippage
 *   costs     brokerage Rs 20 an order, STT 0.1 % of the sale, exchange 0.0350 %, SEBI, stamp 0.003 % of the buy, GST 18 %
 *
 * Every download is cached in ./cache, so a rerun costs nothing. Run: node backtest.js [stocks=60]
 */
const fs = require('fs');
const path = require('path');
const sahi = require('/Users/lbabel/trading/tredye-noti/src/sahi');
const { SahiClient } = require('/Users/lbabel/trading/tredye-noti/src/sahi/client');
const { backtestDay } = require('/Users/lbabel/trading/tredye-noti/src/engine/ob-backtest');
const { volumeProfile } = require('/Users/lbabel/trading/tredye-noti/src/engine/volume-profile');
const { pickOption } = require('/Users/lbabel/trading/tredye-noti/src/engine/option-pick');
const { buildupOf } = require('/Users/lbabel/trading/tredye-noti/src/engine/oi-buildup');

const N_STOCKS = Number(process.argv[2] || 60);
const DAYS = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11',
  '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-21', '2026-12-22'];
const PREV = { '2026-12-01': '2026-11-30' };
DAYS.forEach((d, i) => { if (i) PREV[d] = DAYS[i - 1]; });
const EXPIRY = '29-12-2026';
const EXPIRY_MS = Date.parse('2026-12-29T15:30:00+05:30');
const SLIP = 0.005; // per side, of the premium
const CACHE = path.join(__dirname, 'cache');
fs.mkdirSync(CACHE, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const c = new SahiClient({ dataDir: '/Users/lbabel/trading/tredye-noti/data', candleGapMs: 520 });

async function candles(id, from, to, oi = false) {
  const f = path.join(CACHE, `${id}_${from.slice(0, 10)}_${to.slice(0, 10)}_${oi ? 'oi' : 'p'}.json`);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  for (let tries = 0; tries < 40; tries++) {
    try {
      const bars = (await c._candles('NFO', id, 'ONE_MINUTE', from, to, { oi })) || [];
      fs.writeFileSync(f, JSON.stringify(bars));
      return bars;
    } catch (e) {
      if (e.status !== 429) throw e;
      await sleep(Math.max(1500, (c.pauses.candle || 0) - Date.now() + 300)); // the running app shares this allowance
    }
  }
  throw new Error('rate limited too long');
}

const ist = ms => { const d = new Date(ms + 5.5 * 3600e3); return { day: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes() }; };

function costs(buy, sell, qty) {
  const tb = buy * qty, ts = sell * qty;
  const brokerage = 40, exch = 0.0003503 * (tb + ts), sebi = 1e-6 * (tb + ts), stt = 0.001 * ts, stamp = 0.00003 * tb;
  return brokerage + exch + sebi + stt + stamp + 0.18 * (brokerage + exch + sebi);
}

(async () => {
  if (!(await c.ensureSession())) throw new Error('Sahi not connected: ' + c.lastError);
  await c.ensureInstruments();
  // ---- universe: the F&O stocks with the most turnover (one quotes round)
  const fno = Object.keys(require('/Users/lbabel/trading/tredye-noti/src/market/fno-sectors.json')).filter(s => c.instrumentBySymbol.has(s));
  let uni;
  const uf = path.join(CACHE, 'universe.json');
  if (fs.existsSync(uf)) uni = JSON.parse(fs.readFileSync(uf, 'utf8'));
  else {
    let q = null;
    for (let tries = 0; !q && tries < 30; tries++) {
      try { q = await c.fetchQuotes(fno); } catch (e) { if (e.status !== 429) throw e; await sleep(2500); }
    }
    uni = fno.filter(s => q[s]).sort((a, b) => q[b].volume * q[b].ltp - q[a].volume * q[a].ltp);
    fs.writeFileSync(uf, JSON.stringify(uni));
  }
  uni = uni.slice(0, N_STOCKS);
  // ---- December option contracts from the scrip master
  const csv = fs.readFileSync('/tmp/sahi-ref/instruments.csv', 'utf8').split('\n');
  const col = Object.fromEntries(sahi.splitCsvLine(csv[0]).map((h, i) => [h, i]));
  const opts = new Map();
  const futs = new Map();
  for (const ln of csv.slice(1)) {
    if (!ln.includes(EXPIRY)) continue;
    const f = sahi.splitCsvLine(ln);
    const u = f[col.underlying_symbol];
    if (f[col.instrument_type] === 'OPTSTK' && f[col.expiry_date] === EXPIRY) {
      const l = opts.get(u) || [];
      l.push({ id: f[col.id], strike: Number(f[col.strike_price]), type: f[col.option_type], lot: Number(f[col.lot_size]) });
      opts.set(u, l);
    } else if (f[col.instrument_type] === 'FUTSTK' && f[col.expiry_date] === EXPIRY) futs.set(u, { id: f[col.id], lot: Number(f[col.lot_size]) });
  }

  const trades = [];
  let done = 0;
  for (const sym of uni) {
    done++;
    const sid = c.instrumentBySymbol.get(sym).instrumentToken;
    const fut = futs.get(sym);
    const chainL = opts.get(sym) || [];
    if (!fut || !chainL.length) continue;
    const stock = await candles(sid, '2026-11-30 09:15', '2026-12-22 15:30');
    const futB = await candles(fut.id, '2026-11-30 09:15', '2026-12-22 15:30', true);
    const byDay = new Map();
    for (const b of stock) { const t = ist(b.ts); if (t.min >= 555 && t.min < 930) (byDay.get(t.day) || byDay.set(t.day, []).get(t.day)).push({ ...b, min: t.min }); }
    const futByDay = new Map();
    for (const b of futB) { const t = ist(b.ts); (futByDay.get(t.day) || futByDay.set(t.day, []).get(t.day)).push({ ...b, min: t.min }); }
    for (const day of DAYS) {
      const bars = byDay.get(day);
      const prevBars = byDay.get(PREV[day]);
      if (!bars || bars.length < 300 || !prevBars) continue;
      const prevClose = prevBars[prevBars.length - 1].c;
      const fPrev = futByDay.get(PREV[day]);
      const fToday = futByDay.get(day) || [];
      const fPrevOi = fPrev && fPrev.length ? fPrev[fPrev.length - 1].oi : null;
      // 3-minute candles for the detector: [tSec, o, h, l, c, v]
      const d3 = [];
      for (let k = 0; k < bars.length; k += 3) {
        const g = bars.slice(k, k + 3);
        d3.push([Math.floor(g[0].ts / 1000), g[0].o, Math.max(...g.map(x => x.h)), Math.min(...g.map(x => x.l)), g[g.length - 1].c, g.reduce((a, x) => a + x.v, 0)]);
      }
      const evs = backtestDay(d3, { symbol: sym, date: day, zones: ['wick'], stops: ['atr50'], maxTouches: 1, rng: () => 0.5 });
      // first signal of the day per side, between 09:45 (a profile exists) and 14:30
      const seen = new Set();
      for (const ev of evs.sort((a, b) => a.barOfDay - b.barOfDay)) {
        const sigMin = 555 + ev.barOfDay * 3 + 2; // the close of the touch bar
        if (sigMin < 585 || sigMin > 870 || seen.has(ev.side)) continue;
        seen.add(ev.side);
        const isBull = ev.side === 'BULL';
        const iSig = bars.findIndex(b => b.min === sigMin);
        if (iSig < 30) continue;
        const S = bars[iSig].c;
        const entryStock = ev.R / (ev.riskPct / 100); // the zone-edge fill price (the event gives the risk in rupees and in %)
        const stop = isBull ? entryStock - ev.R : entryStock + ev.R;
        const R = ev.R;
        const target = isBull ? entryStock + 1.45 * R : entryStock - 1.45 * R;
        if (isBull ? !(S > stop && S < target) : !(S < stop && S > target)) continue; // already through a level at the close
        // ---- inputs, as of the signal minute
        const vp = volumeProfile(bars.slice(0, iSig + 1).map(b => [Math.floor(b.ts / 1000), b.o, b.h, b.l, b.c, b.v]), { ltp: S });
        const fNow = [...fToday].filter(b => b.min <= sigMin).pop();
        const buildup = fNow && fPrevOi > 0 ? buildupOf(((S - prevClose) / prevClose) * 100, ((fNow.oi - fPrevOi) / fPrevOi) * 100) : null;
        const strikes = [...new Set(chainL.map(o => o.strike))].sort((a, b) => a - b);
        const ai = strikes.reduce((b, k, i) => (Math.abs(k - S) < Math.abs(strikes[b] - S) ? i : b), 0);
        const near = strikes.slice(Math.max(0, ai - 1), ai + 2);
        const legs = {};
        for (const k of near) for (const type of ['CE', 'PE']) {
          const o = chainL.find(x => x.strike === k && x.type === type);
          if (!o) continue;
          const ob = await candles(o.id, `${PREV[day]} 09:15`, `${day} 15:30`, true);
          const pd = ob.filter(b => ist(b.ts).day === PREV[day]);
          const td = ob.filter(b => ist(b.ts).day === day).map(b => ({ ...b, min: ist(b.ts).min }));
          legs[`${k}${type}`] = { o, prevOi: pd.length ? pd[pd.length - 1].oi : null, td };
        }
        const legAt = (k, type) => {
          const L = legs[`${k}${type}`];
          if (!L) return null;
          const upto = L.td.filter(b => b.min <= sigMin);
          const last = upto[upto.length - 1];
          if (!last || !(last.c > 0)) return null;
          const traded = upto.slice(-15).some(b => b.v > 0);
          return { sym: `${sym} ${k} ${type}`, ltp: last.c, bid: traded ? last.c * (1 - SLIP) : null, ask: traded ? last.c * (1 + SLIP) : null, oi: last.oi || 0, prevOi: L.prevOi, vol: upto.reduce((a, b) => a + b.v, 0), iv: null, delta: null, _L: L };
        };
        const chain = { source: 'replay', expiry: '2026-12-29', expiryMs: EXPIRY_MS, lot: fut.lot, asof: bars[iSig].ts, day, strikes: near.map(k => ({ strike: k, ce: legAt(k, 'CE'), pe: legAt(k, 'PE') })) };
        const op = pickOption({ isBull, ltp: S, stop, target, setupScore: 60, buildup, vp }, chain, bars[iSig].ts);
        if (!op) continue;
        // ---- the trade, on the option's own minute prices
        const L = legs[`${op.strike}${op.type}`];
        const buyBar = L.td.find(b => b.min === sigMin) || L.td.filter(b => b.min <= sigMin).pop();
        if (!buyBar) continue;
        const buy = buyBar.c * (1 + SLIP);
        let exitMin = 915, how = 'time';
        for (let j = iSig + 1; j < bars.length; j++) {
          const b = bars[j];
          if (b.min > 915) break;
          if (isBull ? b.l <= stop : b.h >= stop) { exitMin = b.min; how = 'stop'; break; }
          if (isBull ? b.h >= target : b.l <= target) { exitMin = b.min; how = 'target'; break; }
          exitMin = b.min;
        }
        const sellBar = L.td.filter(b => b.min <= exitMin).pop();
        const sell = Math.max(0.05, sellBar.c * (1 - SLIP));
        const qty = fut.lot;
        const gross = (sell - buy) * qty;
        const net = gross - costs(buy, sell, qty);
        const stockR = (isBull ? 1 : -1) * ((bars.find(b => b.min === exitMin) || bars[bars.length - 1]).c - S) / R;
        const chk = Object.fromEntries(op.chk.map(x => [x[0], x[2]]));
        trades.push({ sym, day, min: sigMin, side: isBull ? 'long' : 'short', S: +S.toFixed(2), stop: +stop.toFixed(2), target: +target.toFixed(2), how, exitMin,
          opt: `${op.strike} ${op.type}`, delta: op.delta, buy: +buy.toFixed(2), sell: +sell.toFixed(2), qty, cost: Math.round(buy * qty), gross: Math.round(gross), net: Math.round(net),
          retPct: +((net / (buy * qty)) * 100).toFixed(2), stockR: +stockR.toFixed(2), verdict: op.v, ...chk });
      }
    }
    process.stderr.write(`${done}/${uni.length} ${sym}: ${trades.length} trades so far\n`);
  }
  fs.writeFileSync(path.join(__dirname, 'trades.json'), JSON.stringify(trades, null, 0));
  console.log(`saved ${trades.length} trades`);
  process.exit(0);
})().catch(e => { console.error('error', e.stack || e.message); process.exit(1); });
