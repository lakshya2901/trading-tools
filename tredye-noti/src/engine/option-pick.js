'use strict';

/**
 * Which option to buy for a stock the order-block chain lists, and whether the evidence lines up.
 *
 * Contract: a call for a bullish setup, a put for a bearish one; the expiry with at least `minDte` days left (the nearest
 * one decays too fast in its last days); the strike whose delta is nearest 0.55 (at or slightly in the money: it follows the
 * stock without paying for much time value), among strikes with a tight spread and open interest.
 *
 * Six checks, each pass / fail / unknown (unknown is not counted against it):
 *   setup    the order-block setup score is at least 50
 *   futoi    the stock's futures show fresh positions on its side (long build-up / short build-up)
 *   vp       today's volume profile backs the direction (price vs POC and value area, POC drift)
 *   optoi    option writers lean the same way: near the money, put OI added beats call OI added (bullish), or the reverse
 *   room     no big option-OI wall stands between the price and the first target
 *   liquid   the chosen option has a spread of at most 3 % and open interest of at least 5 lots
 *   reward   at today's premium, the gain if the stock reaches its first target is at least the loss if it hits its stop (1:1)
 *            (late in a move the stock may already sit near its target: then the option has little left to give)
 * BUY_READY (shown as ALL CLEAR): setup, liquid and reward pass, nothing fails, and at least 3 of the other four are known.
 *   Every check passing is not evidence the trade pays: on Dec 1-22 2026 (1,494 replayed option buys, options-pick/results.txt)
 *   these trades lost about 1.7 % of the premium each after costs, and no check, nor all of them together, changed that.
 * WATCH: setup, liquid and reward pass, one check fails. SKIP: anything else.
 * trade: setup, liquid and reward pass (WATCH or ALL CLEAR): the page highlights these as tradeable now.
 * In the expiry's last 4 days the pick carries a warning: time decay is fastest, and stock options settle by delivery.
 *
 * Stop and target premiums are the option repriced (Black-Scholes, today's implied volatility) at the stock's own stop and
 * first target from the order-block levels, so they move with the chart levels the page draws.
 *
 * chain = { source, expiry 'YYYY-MM-DD', expiryMs, lot, asof, strikes: [{ strike, ce, pe }] }
 * leg   = { sym, ltp, bid, ask, oi, prevOi (null if unknown), vol, iv (fraction | null), delta (| null) }
 */

const { bs, impliedVol, yearsTo } = require('./option-math');
const { profileAgrees } = require('./volume-profile');

const TARGET_DELTA = 0.55;
const MAX_SPREAD_PCT = 3;
const MIN_OI_LOTS = 5;

const tick = v => Math.max(0.05, Math.round(v * 20) / 20);
const r2 = v => Math.round(v * 100) / 100;

function legView(leg, S, K, T, isCall) {
  if (!leg || !(leg.ltp > 0)) return null;
  const bid = leg.bid > 0 ? leg.bid : null;
  const ask = leg.ask > 0 ? leg.ask : null;
  const mid = bid && ask && ask >= bid ? (bid + ask) / 2 : leg.ltp;
  const spreadPct = bid && ask && ask >= bid ? ((ask - bid) / mid) * 100 : null;
  const iv = leg.iv > 0 ? leg.iv : impliedVol(mid, S, K, T, isCall);
  let delta = Number.isFinite(leg.delta) && leg.delta !== 0 ? leg.delta : null;
  if (delta === null && iv) delta = bs(S, K, T, iv, isCall).delta;
  return { ...leg, K, mid, spreadPct, iv, delta };
}

function lakh(n) {
  const a = Math.abs(n);
  const s = a >= 1e7 ? `${(a / 1e7).toFixed(2)} Cr` : a >= 1e5 ? `${(a / 1e5).toFixed(1)} L` : `${Math.round(a / 1e3)}k`;
  return `${n < 0 ? '−' : '+'}${s}`;
}

function pickOption(ctx, chain, nowMs = Date.now()) {
  const { isBull, ltp, stop, target, setupScore = null, buildup = null, vp = null } = ctx;
  if (!chain || !Array.isArray(chain.strikes) || !chain.strikes.length || !(ltp > 0)) return null;
  const T = yearsTo(chain.expiryMs, nowMs);
  const side = isBull ? 'ce' : 'pe';
  const rows = chain.strikes.filter(s => s.strike > 0).sort((a, b) => a.strike - b.strike);
  const views = rows.map(s => ({ K: s.strike, ce: legView(s.ce, ltp, s.strike, T, true), pe: legView(s.pe, ltp, s.strike, T, false) }));

  // ---- the contract
  const cands = views.map(v => v[side]).filter(Boolean);
  if (!cands.length) return null;
  const lot = Number(chain.lot) > 0 ? Number(chain.lot) : null;
  const good = c => c.delta !== null && Math.abs(c.delta) >= 0.4 && Math.abs(c.delta) <= 0.7 && c.spreadPct !== null && c.spreadPct <= MAX_SPREAD_PCT && c.oi > 0;
  const byDelta = (a, b) => Math.abs(Math.abs(a.delta ?? 0) - TARGET_DELTA) - Math.abs(Math.abs(b.delta ?? 0) - TARGET_DELTA);
  const atmK = rows.reduce((best, s) => (Math.abs(s.strike - ltp) < Math.abs(best - ltp) ? s.strike : best), rows[0].strike);
  const pool = cands.filter(good);
  const chosen = pool.length ? pool.sort(byDelta)[0] : cands.filter(c => c.delta !== null).sort(byDelta)[0] || cands.find(c => c.K === atmK) || cands[0];

  // ---- option-chain readings
  const near = views.filter(v => Math.abs(rows.findIndex(r => r.strike === v.K) - rows.findIndex(r => r.strike === atmK)) <= 3);
  let dCE = 0;
  let dPE = 0;
  let known = 0;
  let legsNear = 0;
  for (const v of near) {
    for (const [k, sign] of [['ce', 1], ['pe', -1]]) {
      const l = v[k];
      if (!l) continue;
      legsNear++;
      if (Number.isFinite(l.prevOi) && l.prevOi >= 0 && l.oi >= 0) {
        known++;
        if (sign > 0) dCE += l.oi - l.prevOi;
        else dPE += l.oi - l.prevOi;
      }
    }
  }
  const oiKnown = legsNear > 0 && known >= legsNear * 0.75;
  let ceOi = 0;
  let peOi = 0;
  for (const v of views) {
    ceOi += v.ce?.oi || 0;
    peOi += v.pe?.oi || 0;
  }
  const above = views.filter(v => v.K >= ltp && v.ce?.oi > 0);
  const below = views.filter(v => v.K <= ltp && v.pe?.oi > 0);
  const callWall = above.length ? above.reduce((b, v) => (v.ce.oi > b.ce.oi ? v : b)).K : null;
  const putWall = below.length ? below.reduce((b, v) => (v.pe.oi > b.pe.oi ? v : b)).K : null;

  // ---- the six checks
  const checks = [];
  const add = (key, label, pass, why) => checks.push({ key, label, pass, why });

  add('setup', 'Order-block setup', setupScore === null ? null : setupScore >= 50, setupScore === null ? 'no setup score' : `setup score ${Math.round(setupScore)} (needs 50)`);

  const bu = String(buildup || '').toUpperCase();
  if (!bu) add('futoi', 'Futures OI', null, 'no live futures OI for this stock');
  else {
    const fresh = isBull ? bu.startsWith('LONG BUILD') : bu.startsWith('SHORT BUILD');
    const note = bu.startsWith('SHORT COVER') ? 'shorts covering: price up on falling OI, no fresh buying' : bu.startsWith('LONG UNWIND') ? 'longs exiting: price down on falling OI, no fresh selling' : bu.toLowerCase();
    add('futoi', 'Futures OI', fresh, fresh ? `${bu.toLowerCase()}: fresh ${isBull ? 'buying' : 'selling'} in the futures` : note);
  }

  const pa = profileAgrees(vp, isBull);
  add('vp', 'Volume profile', pa.pass, pa.why);

  if (!oiKnown) add('optoi', 'Option writers', null, 'yesterday\u2019s option OI not known yet');
  else {
    const pass = isBull ? dPE > dCE && dPE > 0 : dCE > dPE && dCE > 0;
    add('optoi', 'Option writers', pass, `near the money: puts ${lakh(dPE)}, calls ${lakh(dCE)} OI today${pass ? (isBull ? ' (put writers defend below)' : ' (call writers cap above)') : ''}`);
  }

  if (!(target > 0)) add('room', 'Room to target', null, 'no target level');
  else if (isBull) {
    const blocked = callWall !== null && callWall > ltp && callWall < target;
    add('room', 'Room to target', !blocked, callWall === null ? 'no call OI wall above' : blocked ? `call OI wall at ${callWall} before target ${r2(target)}` : `biggest call OI at ${callWall}, beyond target ${r2(target)}`);
  } else {
    const blocked = putWall !== null && putWall < ltp && putWall > target;
    add('room', 'Room to target', !blocked, putWall === null ? 'no put OI wall below' : blocked ? `put OI wall at ${putWall} before target ${r2(target)}` : `biggest put OI at ${putWall}, beyond target ${r2(target)}`);
  }

  const oiLots = lot ? chosen.oi / lot : null;
  const liq = chosen.spreadPct !== null && chosen.spreadPct <= MAX_SPREAD_PCT && (oiLots === null || oiLots >= MIN_OI_LOTS);
  add('liquid', 'Liquidity', chosen.spreadPct === null ? false : liq,
    chosen.spreadPct === null ? 'no bid / ask to judge the spread' : `spread ${chosen.spreadPct.toFixed(1)}%${oiLots !== null ? ` · OI ${Math.round(oiLots)} lots` : ''}${liq ? '' : ` (needs ≤ ${MAX_SPREAD_PCT}% and ≥ ${MIN_OI_LOTS} lots)`}`);

  // ---- premiums at the stock's own levels (bought at the ask; the stop is a sale, so it gives up half the spread too)
  const isCall = side === 'ce';
  const entry = chosen.ask > 0 ? chosen.ask : chosen.ltp;
  const ivUse = impliedVol(chosen.mid, ltp, chosen.K, T, isCall) || chosen.iv;
  const halfSpread = chosen.ask > 0 && chosen.bid > 0 ? (chosen.ask - chosen.bid) / 2 : 0;
  const at = S => (ivUse ? bs(S, chosen.K, T, ivUse, isCall).price : null);
  const sp = stop > 0 && ivUse ? tick(Math.max(0.05, at(stop) - halfSpread)) : null;
  const tp = target > 0 && ivUse ? tick(Math.max(0.05, at(target) - halfSpread)) : null;
  if (sp === null || tp === null) add('reward', 'Reward vs risk', null, 'no stop / target level to price the option at');
  else {
    const gain = tp - entry;
    const lose = entry - sp;
    const ratio = lose > 0 ? gain / lose : null;
    const pass = ratio !== null && ratio >= 1;
    add('reward', 'Reward vs risk', pass, ratio === null ? 'the stop does not lose money: check the levels' : `₹${r2(gain)} to gain vs ₹${r2(lose)} to lose a share (1:${ratio > 0 ? ratio.toFixed(1) : '0'})${pass ? '' : ' — needs at least 1:1; the stock may already be near its target'}`);
  }

  const get = k => checks.find(c => c.key === k);
  const MUST = ['setup', 'liquid', 'reward'];
  const must = MUST.every(k => get(k).pass === true);
  const others = checks.filter(c => !MUST.includes(c.key));
  const fails = others.filter(c => c.pass === false).length;
  const knownOthers = others.filter(c => c.pass !== null).length;
  const verdict = must && fails === 0 && knownOthers >= 3 ? 'BUY_READY' : must && fails <= 1 ? 'WATCH' : 'SKIP';
  const dayLater = ivUse ? bs(ltp, chosen.K, Math.max(T - 1 / 365, 1e-6), ivUse, isCall).price : null;
  const theta = ivUse && dayLater !== null ? r2(dayLater - at(ltp)) : null;
  const dte = Math.max(0, Math.round((chain.expiryMs - nowMs) / 86400000));
  const passes = checks.filter(c => c.pass === true).length;
  const knownAll = checks.filter(c => c.pass !== null).length;

  return {
    v: verdict,
    n: passes,
    k: knownAll,
    sym: chosen.sym || null,
    strike: chosen.K,
    type: isCall ? 'CE' : 'PE',
    exp: chain.expiry,
    dte,
    prem: r2(entry),
    ltp: r2(chosen.ltp),
    bid: chosen.bid || null,
    ask: chosen.ask || null,
    spr: chosen.spreadPct !== null ? r2(chosen.spreadPct) : null,
    oi: chosen.oi || 0,
    oiChgPct: Number.isFinite(chosen.prevOi) && chosen.prevOi > 0 ? r2(((chosen.oi - chosen.prevOi) / chosen.prevOi) * 100) : null,
    vol: chosen.vol || 0,
    iv: ivUse ? r2(ivUse * 100) : null,
    delta: chosen.delta !== null ? r2(chosen.delta) : null,
    lot,
    cost: lot ? Math.round(entry * lot) : null,
    sp,
    tp,
    win: lot && tp !== null ? Math.round((tp - entry) * lot) : null,
    loss: lot && sp !== null ? Math.round((sp - entry) * lot) : null,
    theta: theta !== null && lot ? Math.round(theta * lot) : null,
    rr: sp !== null && tp !== null && entry - sp > 0 ? r2((tp - entry) / (entry - sp)) : null,
    trade: must,
    warn: dte <= 4 ? 'expiry week: fastest time decay, and stock options settle by delivery (many brokers square off or block them)' : null,
    ch: { pcr: ceOi > 0 ? r2(peOi / ceOi) : null, callWall, putWall, dCE: oiKnown ? dCE : null, dPE: oiKnown ? dPE : null },
    chk: checks.map(c => [c.key, c.label, c.pass, c.why]),
    src: chain.source || null,
    asof: chain.asof || null,
  };
}

module.exports = { pickOption, TARGET_DELTA, MAX_SPREAD_PCT, MIN_OI_LOTS };
