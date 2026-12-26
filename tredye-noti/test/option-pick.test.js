'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bs, impliedVol, yearsTo } = require('../src/engine/option-math');
const { volumeProfile, profileAgrees } = require('../src/engine/volume-profile');
const { pickOption } = require('../src/engine/option-pick');

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} vs ${b}`);

test('Black-Scholes matches the textbook case and put-call parity', () => {
  // Hull: S=42, K=40, r=10%, sigma=20%, T=0.5 -> call 4.76, put 0.81
  near(bs(42, 40, 0.5, 0.2, true, 0.1).price, 4.76, 0.01, 'call');
  near(bs(42, 40, 0.5, 0.2, false, 0.1).price, 0.81, 0.01, 'put');
  const c = bs(1228.8, 1240, 30 / 365, 0.24, true);
  const p = bs(1228.8, 1240, 30 / 365, 0.24, false);
  near(c.price - p.price, 1228.8 - 1240 * Math.exp(-0.065 * 30 / 365), 1e-6, 'parity');
  assert.ok(c.delta > 0.4 && c.delta < 0.5 && p.delta < -0.5 && p.delta > -0.6);
  assert.equal(bs(100, 90, 0, 0.2, true).price, 10);
});

test('implied volatility recovers the volatility that made the price', () => {
  for (const sig of [0.12, 0.3, 0.75]) {
    const px = bs(500, 520, 20 / 365, sig, false).price;
    near(impliedVol(px, 500, 520, 20 / 365, false), sig, 1e-4, `sigma ${sig}`);
  }
  assert.equal(impliedVol(5, 100, 90, 0.1, true), null, 'below intrinsic');
  assert.equal(impliedVol(0, 100, 90, 0.1, true), null);
});

test('yearsTo never goes below half an hour', () => {
  const now = Date.UTC(2026, 11, 29, 10, 0, 0);
  near(yearsTo(now - 1000, now), 30 / (60 * 24 * 365), 1e-12);
  near(yearsTo(now + 365 * 86400000, now), 1, 1e-12);
});

function tape(fn, n = 90, start = 1798100000) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const [o, h, l, c, v] = fn(i);
    out.push([start + i * 60, o, h, l, c, v]);
  }
  return out;
}

test('volume profile: POC at the busiest price, value area holds 70 % around it, POC drift over the last hour', () => {
  // 60 quiet minutes trading 100-101, then 30 busy minutes at 104-105: the busy band is the POC, and the POC moved up
  const t = tape(i => (i < 60 ? [100.5, 101, 100, 100.5, 1000] : [104.5, 105, 104, 104.5, 5000]));
  const vp = volumeProfile(t, { ltp: 104.8 });
  assert.ok(vp.poc >= 104 && vp.poc <= 105, `poc ${vp.poc}`);
  assert.ok(vp.val >= 103.9 && vp.vah <= 105.01, `value area ${vp.val}-${vp.vah}`);
  assert.equal(vp.pos, 'UPPER_VALUE');
  assert.ok(vp.pocShiftPct > 3, `shift ${vp.pocShiftPct}`);
  assert.equal(profileAgrees(vp, true).pass, true);
  assert.equal(profileAgrees(vp, false).pass, false);
  assert.equal(volumeProfile(t.slice(0, 20)), null, 'needs 30 minutes');
  assert.equal(profileAgrees(null, true).pass, null);
});

test('volume profile: above the POC but with the POC sinking does not back a long', () => {
  const t = tape(i => (i < 60 ? [110.5, 111, 110, 110.5, 5000] : [100.5, 101, 100, 100.5, 3000]));
  const vp = volumeProfile(t, { ltp: 112 });
  assert.equal(vp.pos, 'ABOVE_VALUE');
  assert.equal(profileAgrees(vp, true).pass, true, 'accepted above the value area counts even with a sinking POC');
  // 30 busy minutes at 110-111, then an hour at 104-105: the POC has slid down to 104.5; price 105.5 sits above it, inside value
  const vp2 = volumeProfile(tape(i => (i < 30 ? [110.5, 111, 110, 110.5, 4000] : [104.5, 105, 104, 104.5, 3000])), { ltp: 105.5 });
  assert.equal(vp2.pos, 'UPPER_VALUE');
  assert.ok(vp2.pocShiftPct < 0);
  assert.equal(profileAgrees(vp2, true).pass, false);
});

// a chain priced off one volatility, with OI that leans bullish (put writing near the money)
function chain({ S = 1228.8, sig = 0.24, dte = 31, lot = 500, spread = 0.01, prevOi = true, callWallAt = 1300 } = {}) {
  const now = Date.UTC(2026, 11, 24, 6, 0, 0);
  const expiryMs = now + dte * 86400000;
  const T = yearsTo(expiryMs, now);
  const strikes = [];
  for (let k = 1160; k <= 1300; k += 20) {
    const mk = (isCall, oi, prev) => {
      const px = bs(S, k, T, sig, isCall).price;
      return { sym: `R${k}${isCall ? 'CE' : 'PE'}`, ltp: Math.round(px * 20) / 20, bid: Math.round(px * (1 - spread / 2) * 20) / 20, ask: Math.round(px * (1 + spread / 2) * 20) / 20, oi, prevOi: prevOi ? prev : null, vol: 1000, iv: null, delta: null };
    };
    const ceOi = k === callWallAt ? 900000 : 200000;
    strikes.push({ strike: k, ce: mk(true, ceOi, ceOi - 10000), pe: mk(false, 300000, k <= 1240 ? 220000 : 300000) });
  }
  return { now, ch: { source: 'test', expiry: '2027-01-24', expiryMs, lot, asof: now, day: '2026-12-24', strikes } };
}
const vpUp = { poc: 1220, vah: 1226, val: 1214, ltp: 1228.8, pos: 'ABOVE_VALUE', pocShiftPct: 0.2 };

test('a bullish setup with everything lined up is BUY-READY on a near-0.55-delta call', () => {
  const { now, ch } = chain();
  const op = pickOption({ isBull: true, ltp: 1228.8, stop: 1218, target: 1250, setupScore: 72, buildup: 'LONG BUILD-UP', vp: vpUp }, ch, now);
  assert.equal(op.type, 'CE');
  assert.equal(op.v, 'BUY_READY', JSON.stringify(op.chk));
  assert.ok(Math.abs(op.delta) >= 0.45 && Math.abs(op.delta) <= 0.65, `delta ${op.delta}`);
  assert.ok(op.strike <= 1240 && op.strike >= 1200, `strike ${op.strike}`);
  assert.ok(op.sp < op.prem && op.prem < op.tp, `stop ${op.sp} < entry ${op.prem} < target ${op.tp}`);
  assert.equal(op.cost, Math.round(op.prem * 500));
  assert.ok(op.win > 0 && op.loss < 0 && op.theta < 0);
  assert.equal(op.n, 7);
  assert.equal(op.chk.find(c => c[0] === 'reward')[2], true);
  assert.ok(op.ch.dPE > op.ch.dCE);
  near(op.iv, 24, 1.5, 'iv');
});

test('the same chain for a bearish setup: writers lean the other way, so it is not BUY-READY', () => {
  const { now, ch } = chain();
  const op = pickOption({ isBull: false, ltp: 1228.8, stop: 1240, target: 1205, setupScore: 72, buildup: 'SHORT BUILD-UP', vp: { ...vpUp, pos: 'BELOW_VALUE', ltp: 1228.8, poc: 1235, val: 1230 } }, ch, now);
  assert.equal(op.type, 'PE');
  assert.notEqual(op.v, 'BUY_READY');
  assert.equal(op.chk.find(c => c[0] === 'optoi')[2], false);
  assert.ok(op.sp < op.prem && op.prem < op.tp, 'a put gains as the stock falls');
});

test('a call wall before the target fails "room"; unknown OI history is unknown, not a fail', () => {
  const { now, ch } = chain({ callWallAt: 1240, prevOi: false });
  const op = pickOption({ isBull: true, ltp: 1228.8, stop: 1218, target: 1250, setupScore: 72, buildup: 'LONG BUILD-UP', vp: vpUp }, ch, now);
  assert.equal(op.chk.find(c => c[0] === 'room')[2], false);
  assert.equal(op.chk.find(c => c[0] === 'optoi')[2], null);
  assert.equal(op.v, 'WATCH');
});

test('a wide spread or a weak setup can never be BUY-READY', () => {
  const { now, ch } = chain({ spread: 0.08 });
  const wide = pickOption({ isBull: true, ltp: 1228.8, stop: 1218, target: 1250, setupScore: 72, buildup: 'LONG BUILD-UP', vp: vpUp }, ch, now);
  assert.equal(wide.chk.find(c => c[0] === 'liquid')[2], false);
  assert.equal(wide.v, 'SKIP');
  const { ch: ch2 } = chain();
  const weak = pickOption({ isBull: true, ltp: 1228.8, stop: 1218, target: 1250, setupScore: 30, buildup: 'LONG BUILD-UP', vp: vpUp }, ch2, now);
  assert.equal(weak.v, 'SKIP');
});

test('short covering is not counted as fresh buying', () => {
  const { now, ch } = chain();
  const op = pickOption({ isBull: true, ltp: 1228.8, stop: 1218, target: 1250, setupScore: 72, buildup: 'SHORT COVERING', vp: vpUp }, ch, now);
  const c = op.chk.find(x => x[0] === 'futoi');
  assert.equal(c[2], false);
  assert.match(c[3], /shorts covering/);
  assert.equal(op.v, 'WATCH');
});

test('no chain, no pick', () => {
  assert.equal(pickOption({ isBull: true, ltp: 100 }, null), null);
  assert.equal(pickOption({ isBull: true, ltp: 100 }, { strikes: [] }), null);
});

test('a stock already at its target: the option has little left to give, so the reward check fails and it is SKIP', () => {
  const { now, ch } = chain();
  const op = pickOption({ isBull: true, ltp: 1228.8, stop: 1210, target: 1230, setupScore: 72, buildup: 'LONG BUILD-UP', vp: vpUp }, ch, now);
  const c = op.chk.find(x => x[0] === 'reward');
  assert.equal(c[2], false, c[3]);
  assert.match(c[3], /near its target/);
  assert.equal(op.v, 'SKIP');
});

test('futures build-up from the feed’s own yesterday OI when the daily history is missing (Sahi)', () => {
  const { stockOi } = require('../src/engine/oi-buildup');
  const contracts = [{ key: 'NFO:A' }, { key: 'NFO:B' }];
  assert.equal(stockOi({ contracts, seriesByKey: {}, live: { oi: 1100 }, day: '2026-12-24', priceChgPct: 1 }), null, 'no history, no yesterday OI: no answer');
  const v = stockOi({ contracts, seriesByKey: {}, live: { oi: 1100, prevOi: 1000 }, day: '2026-12-24', priceChgPct: 1.2 });
  assert.deepEqual(v, { oi: 1100, prevOi: 1000, oiChgPct: 10, buildup: 'LONG BUILD-UP', src: 'LIVE' });
  assert.equal(stockOi({ contracts, seriesByKey: {}, live: { oi: 900, prevOi: 1000 }, day: '2026-12-24', priceChgPct: 0.5 }).buildup, 'SHORT COVERING');
});

test('live futures OI sums yesterday’s OI only when every contract has it', () => {
  const { AngelClient } = require('../src/angel/client');
  const c = new AngelClient({ apiKey: '', clientCode: '', mpin: '', totpSecret: '', sessionFile: '/nonexistent/s.json', instrumentsFile: '/nonexistent/i.json' });
  const now = Date.UTC(2026, 11, 24, 6, 0, 0);
  c.futuresBySymbol.set('X', [{ key: 'NFO:X1', expiry: now + 5 * 86400000 }, { key: 'NFO:X2', expiry: now + 35 * 86400000 }]);
  c.futureTicks.set('NFO:X1', { oi: 600, prevOi: 500 });
  c.futureTicks.set('NFO:X2', { oi: 400, prevOi: 450 });
  assert.equal(c.liveFuturesOi('X', now).prevOi, 950);
  assert.equal(c.liveFuturesOi('X', now).oi, 1000);
  c.futureTicks.set('NFO:X2', { oi: 400, prevOi: null });
  assert.equal(c.liveFuturesOi('X', now).prevOi, null);
});

test('tradeable now: setup, liquidity and a reward of at least 1:1 (WATCH counts, SKIP does not); the ratio is reported', () => {
  const { now, ch } = chain();
  const ready = pickOption({ isBull: true, ltp: 1228.8, stop: 1218, target: 1250, setupScore: 72, buildup: 'LONG BUILD-UP', vp: vpUp }, ch, now);
  assert.equal(ready.trade, true);
  assert.ok(ready.rr >= 1, `rr ${ready.rr}`);
  const watch = pickOption({ isBull: true, ltp: 1228.8, stop: 1218, target: 1250, setupScore: 72, buildup: 'SHORT COVERING', vp: vpUp }, ch, now);
  assert.equal(watch.v, 'WATCH');
  assert.equal(watch.trade, true);
  const skip = pickOption({ isBull: true, ltp: 1228.8, stop: 1210, target: 1230, setupScore: 72, buildup: 'LONG BUILD-UP', vp: vpUp }, ch, now);
  assert.equal(skip.trade, false);
  assert.ok(skip.rr < 1);
});

test('reward exactly at the risk passes (1:1 is enough), just under does not', () => {
  const { now, ch } = chain({ spread: 0 });
  // find a target that gives about 1:1 on the chosen option, by bisection on the target price
  const at = tgt => pickOption({ isBull: true, ltp: 1228.8, stop: 1218, target: tgt, setupScore: 72, buildup: 'LONG BUILD-UP', vp: vpUp }, ch, now);
  let lo = 1229, hi = 1260;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (at(mid).rr >= 1) hi = mid; else lo = mid; }
  assert.equal(at(hi + 0.6).chk.find(c => c[0] === 'reward')[2], true);
  assert.equal(at(lo - 0.6).chk.find(c => c[0] === 'reward')[2], false);
});

test('the expiry week carries a warning; a month out does not', () => {
  const { now, ch } = chain({ dte: 4 });
  const op = pickOption({ isBull: true, ltp: 1228.8, stop: 1218, target: 1250, setupScore: 72, buildup: 'LONG BUILD-UP', vp: vpUp }, ch, now);
  assert.match(op.warn, /expiry week/);
  const { now: n2, ch: c2 } = chain({ dte: 31 });
  assert.equal(pickOption({ isBull: true, ltp: 1228.8, stop: 1218, target: 1250, setupScore: 72, buildup: 'LONG BUILD-UP', vp: vpUp }, c2, n2).warn, null);
});
