'use strict';
// Summarise trades.json from backtest.js: every check and verdict, pass vs fail, net of costs, in both halves of the period.
const fs = require('fs');
const T = JSON.parse(fs.readFileSync(require('path').join(__dirname, 'trades.json'), 'utf8'));
const days = [...new Set(T.map(t => t.day))].sort();
const half = days[Math.floor(days.length / 2)];

function stats(g) {
  if (!g.length) return null;
  const r = g.map(t => t.retPct);
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, r.length - 1));
  const net = g.reduce((a, t) => a + t.net, 0);
  return {
    n: g.length,
    win: Math.round((100 * g.filter(t => t.net > 0).length) / g.length),
    ret: mean,
    ci: (1.96 * sd) / Math.sqrt(r.length),
    perLot: Math.round(net / g.length),
    stockR: g.reduce((a, t) => a + t.stockR, 0) / g.length,
    grossRet: g.reduce((a, t) => a + t.gross / t.cost * 100, 0) / g.length,
  };
}
const fmt = s => (s ? `${String(s.n).padStart(4)}  ${String(s.win).padStart(3)}%  ${(s.grossRet >= 0 ? '+' : '') + s.grossRet.toFixed(1).padStart(5)}%  ${(s.ret >= 0 ? '+' : '') + s.ret.toFixed(1).padStart(5)}% ±${s.ci.toFixed(1).padStart(4)}  ${String(s.perLot).padStart(7)}  ${(s.stockR >= 0 ? '+' : '') + s.stockR.toFixed(2)}` : '   0');
const row = (label, g) => {
  const a = stats(g.filter(t => t.day < half));
  const b = stats(g.filter(t => t.day >= half));
  console.log(`${label.padEnd(34)} ${fmt(stats(g))}   | 1st half ${a ? (a.ret >= 0 ? '+' : '') + a.ret.toFixed(1) + '% (' + a.n + ')' : '-'}  2nd half ${b ? (b.ret >= 0 ? '+' : '') + b.ret.toFixed(1) + '% (' + b.n + ')' : '-'}`);
};

console.log(`${T.length} option trades, ${new Set(T.map(t => t.sym)).size} stocks, ${days.length} sessions (${days[0]} to ${days[days.length - 1]}); halves split at ${half}`);
console.log('return = % of the premium paid, per trade; "net" after brokerage, taxes and 0.5% slippage each way\n');
console.log(`${''.padEnd(34)}    n   win   gross    net (95% range)  ₹/lot  stock R`);
row('ALL order-block signals', T);
row('  longs (calls)', T.filter(t => t.side === 'long'));
row('  shorts (puts)', T.filter(t => t.side === 'short'));
console.log('');
for (const [k, label] of [['vp', 'Volume profile'], ['futoi', 'Futures OI build-up'], ['optoi', 'Option writers'], ['reward', 'Reward vs risk'], ['liquid', 'Liquidity (traded lately)']]) {
  row(`${label}: pass`, T.filter(t => t[k] === true));
  row(`${label}: fail`, T.filter(t => t[k] === false));
  const u = T.filter(t => t[k] === null);
  if (u.length) row(`${label}: unknown`, u);
}
console.log('');
for (const v of ['BUY_READY', 'WATCH', 'SKIP']) row(`Verdict ${v}`, T.filter(t => t.verdict === v));
console.log('');
for (const h of ['target', 'stop', 'time']) row(`exit by ${h}`, T.filter(t => t.how === h));
