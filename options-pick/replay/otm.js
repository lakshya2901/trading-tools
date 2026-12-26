'use strict';
/**
 * Dec 24: every stock that turned purple (first purple minute), one lot of the FIRST OUT-OF-THE-MONEY December option on its side
 * (call: the first strike above the price at the signal; put: the first strike below it), bought at that minute's close + 0.5 %.
 * Exit on the option's own price, net of brokerage / STT / exchange / SEBI / stamp / GST: out at -Rs `stop`, or take +Rs `target`,
 * whichever trades first (the loss side first inside one minute: the conservative order); else 15:15.
 * Needs the cached Groww minute candles (replay/gw) and purple.json from replay.js.
 */
const fs = require('fs');
const path = require('path');
const SLIP = 0.005;
const DAY = '2026-12-24';
const BASE = Date.parse(`${DAY}T09:15:00+05:30`);
const GW = path.join(__dirname, 'gw');
const purple = JSON.parse(fs.readFileSync(path.join(__dirname, 'purple.json'), 'utf8'));
const master = JSON.parse(fs.readFileSync('/tmp/angel-master.json', 'utf8'));

const STRIKES = new Map();
const LOT = new Map();
for (const r of master) {
  if (r.exch_seg !== 'NFO' || r.instrumenttype !== 'OPTSTK' || r.expiry !== '29DEC2026') continue;
  LOT.set(r.name, Number(r.lotsize));
  const l = STRIKES.get(r.name) || new Set();
  l.add(Number(r.strike) / 100);
  STRIKES.set(r.name, l);
}
for (const [k, v] of STRIKES) STRIKES.set(k, [...v].sort((a, b) => a - b));

function gw(sym) {
  try {
    return JSON.parse(fs.readFileSync(path.join(GW, sym + '.json'), 'utf8')).map(r => ({ ms: Date.parse(`${r[0]}+05:30`), day: r[0].slice(0, 10), o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] || 0 }));
  } catch { return null; }
}
function costs(buy, sell, qty) {
  const tb = buy * qty, ts = sell * qty;
  const brokerage = 40, exch = 0.0003503 * (tb + ts), sebi = 1e-6 * (tb + ts), stt = 0.001 * ts, stamp = 0.00003 * tb;
  return brokerage + exch + sebi + stt + stamp + 0.18 * (brokerage + exch + sebi);
}
const hhmm = ms => new Date(ms + 5.5 * 3600e3).toISOString().slice(11, 16);
const minuteOf = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)) - 555;

// first purple minute of each stock (either expiry's signal), and its side
const ONLY = process.argv[2] || 'all';   // all | bull | bear
const first = new Map();
for (const p of purple) {
  if (ONLY !== 'all' && p.side !== ONLY) continue;
  const m = minuteOf(p.t);
  if (!first.has(p.sym) || m < first.get(p.sym).i) first.set(p.sym, { sym: p.sym, side: p.side, ltp: p.ltp, i: m, t: p.t });
}

function run(stop, target, { requireTraded = true } = {}) {
  const out = []; const skipped = [];
  for (const p of first.values()) {
    const bull = p.side === 'bull';
    const ks = STRIKES.get(p.sym) || [];
    const k = bull ? ks.find(x => x > p.ltp) : [...ks].reverse().find(x => x < p.ltp);
    if (!k) { skipped.push([p.sym, 'no strike beyond the price']); continue; }
    const rows = gw(`NSE-${p.sym}-29Dec26-${("%g").replace('%g', k)}-${bull ? 'CE' : 'PE'}`);
    if (!rows || !rows.length) { skipped.push([p.sym, `no Dec ${k} ${bull ? 'CE' : 'PE'} data`]); continue; }
    const day = rows.filter(r => r.day === DAY);
    const entryMs = BASE + (p.i + 1) * 60000 - 1000;
    const upto = day.filter(r => r.ms <= entryMs);
    const bar = upto[upto.length - 1];
    if (!bar || !(bar.c > 0)) { skipped.push([p.sym, 'option had no price yet']); continue; }
    if (requireTraded && !upto.slice(-15).some(r => r.v > 0)) { skipped.push([p.sym, 'option did not trade in the last 15 minutes']); continue; }
    const qty = LOT.get(p.sym);
    const buy = bar.c * (1 + SLIP);
    let pT = buy + target / qty;
    for (let n = 0; n < 6; n++) pT = buy + (target + costs(buy, pT, qty)) / qty;
    let pS = buy - stop / qty;
    for (let n = 0; n < 6; n++) pS = buy - (stop - costs(buy, Math.max(0.05, pS), qty)) / qty;
    pS = Math.max(0.05, pS);
    const limitPx = pT / (1 - SLIP), stopPx = pS / (1 - SLIP);
    let sell = null, how = '15:15', at = null;
    for (const r of day.filter(r => r.ms > entryMs)) {
      if (r.l <= stopPx) { sell = Math.max(0.05, Math.min(pS, r.o * (1 - SLIP))); how = 'stop'; at = r.ms; break; }
      if (target && r.h >= limitPx) { sell = pT; how = 'target'; at = r.ms; break; }
    }
    if (sell === null) { const last = day[day.length - 1]; sell = Math.max(0.05, last.c * (1 - SLIP)); at = last.ms; }
    const net = (sell - buy) * qty - costs(buy, sell, qty);
    out.push({ sym: p.sym, side: bull ? 'call' : 'put', time: p.t, opt: `${k} ${bull ? 'CE' : 'PE'}`, buy: +buy.toFixed(2), lot: qty, cost: Math.round(buy * qty),
      stopTicks: +((stop / qty) / 0.05).toFixed(1), exit: `${how} ${hhmm(at)}`, mins: Math.round((at - entryMs) / 60000), net: Math.round(net), how });
  }
  return { trades: out.sort((a, b) => a.time.localeCompare(b.time)), skipped };
}

const base = run(500, 1000);
console.log(`[${ONLY}] ${first.size} stocks turned purple on Dec 24; ${base.trades.length} traded (${base.skipped.length} skipped: ${base.skipped.map(s => s[0] + ' (' + s[1] + ')').join('; ') || 'none'})\n`);
console.table(base.trades.map(t => ({ time: t.time, stock: t.sym, option: t.opt, buy: t.buy, lot: t.lot, cost: t.cost, 'stop = ticks': t.stopTicks, exit: t.exit, 'min': t.mins, 'P&L': t.net })));

const summary = (label, r) => {
  const t = r.trades; const sum = t.reduce((a, x) => a + x.net, 0); const w = t.filter(x => x.net > 0);
  const l = t.filter(x => x.net <= 0);
  console.log(`${label.padEnd(40)} ${String(t.length).padStart(3)} trades | day P&L ₹${sum.toLocaleString('en-IN').padStart(8)} | won ${String(w.length).padStart(2)} (${Math.round(100 * w.length / t.length)}%) | avg win ₹${w.length ? Math.round(w.reduce((a, x) => a + x.net, 0) / w.length) : 0} | avg loss ₹${l.length ? Math.round(l.reduce((a, x) => a + x.net, 0) / l.length) : 0} | target hit ${t.filter(x => x.how === 'target').length}, stopped ${t.filter(x => x.how === 'stop').length}, 15:15 ${t.filter(x => x.how === '15:15').length}`);
};
console.log('');
summary('stop -500, target +1000', base);
summary('stop -500, target +1500', run(500, 1500));
summary('stop -500, target +2000', run(500, 2000));
summary('stop -500, no target (hold to 15:15)', run(500, 0));
summary('stop -1000, target +1000', run(1000, 1000));
summary('stop -500, target +1000 (also illiquid)', run(500, 1000, { requireTraded: false }));
const sub = base.trades.filter(t => t.stopTicks < 2);
console.log(`\n${sub.length} of ${base.trades.length} trades have a ₹500 stop of under 2 option ticks (₹0.05): the stop is a single tick away, so fills at that price are optimistic: ${sub.map(t => t.sym).join(', ')}`);
const real = { trades: base.trades.filter(t => t.stopTicks >= 2) };
summary('stop -500, target +1000, stop >= 2 ticks', real);
fs.writeFileSync(path.join(__dirname, 'otm_trades.json'), JSON.stringify(base.trades, null, 1));
