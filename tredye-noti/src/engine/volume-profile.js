'use strict';

/**
 * Today's volume profile from 1-minute candles, the same way the page draws it on each tile:
 *   each bar's volume is spread evenly over its high–low range, on `bins` equal bands of the day's range;
 *   POC  = the band with the most volume (the price the market accepted most);
 *   value area = 70 % of the day's volume, grown outward from the POC one band at a time, taking the
 *                busier neighbour first (the standard market-profile rule); VAH / VAL are its edges.
 * It also reports where the POC was an hour ago, so a POC that is climbing (buyers accepting higher prices)
 * or sinking can be told from one that is flat.
 *
 * Candle tuple: [tSec, open, high, low, close, volume]. Returns null with fewer than `minBars` traded bars.
 */

function buildProfile(bars, bins) {
  let lo = Infinity;
  let hi = -Infinity;
  let total = 0;
  for (const c of bars) {
    lo = Math.min(lo, c[3]);
    hi = Math.max(hi, c[2]);
    total += c[5];
  }
  if (!(total > 0) || !Number.isFinite(lo)) return null;
  const span = hi - lo;
  if (!(span > 0)) return { lo, hi, total, step: 0, poc: lo, vah: lo, val: lo };
  const step = span / bins;
  const vap = new Float64Array(bins);
  for (const c of bars) {
    const a = Math.min(bins - 1, Math.max(0, Math.floor((c[3] - lo) / step)));
    const b = Math.min(bins - 1, Math.max(0, Math.floor((c[2] - lo) / step)));
    const share = c[5] / (b - a + 1);
    for (let k = a; k <= b; k++) vap[k] += share;
  }
  let best = 0;
  for (let k = 1; k < bins; k++) if (vap[k] > vap[best]) best = k;
  let a = best;
  let b = best;
  let inside = vap[best];
  while (inside < total * 0.7 && (a > 0 || b < bins - 1)) {
    const down = a > 0 ? vap[a - 1] : -1;
    const up = b < bins - 1 ? vap[b + 1] : -1;
    if (up >= down) inside += vap[++b];
    else inside += vap[--a];
  }
  const r2 = v => Math.round(v * 100) / 100;
  return { lo, hi, total, step, poc: r2(lo + (best + 0.5) * step), val: r2(lo + a * step), vah: r2(lo + (b + 1) * step) };
}

function volumeProfile(candles, { bins = 60, minBars = 30, lookbackMin = 60, ltp = null } = {}) {
  if (!Array.isArray(candles)) return null;
  const bars = candles.filter(c => Array.isArray(c) && Number.isFinite(c[2]) && Number.isFinite(c[3]) && c[2] >= c[3] && c[5] > 0);
  if (bars.length < minBars) return null;
  const now = buildProfile(bars, bins);
  if (!now) return null;
  const px = Number(ltp) > 0 ? Number(ltp) : bars[bars.length - 1][4];
  // the POC an hour ago, from the bars that had closed by then (needs at least `minBars` of them)
  const cut = bars[bars.length - 1][0] - lookbackMin * 60;
  const earlier = bars.filter(c => c[0] <= cut);
  const then = earlier.length >= minBars ? buildProfile(earlier, bins) : null;
  const pocShiftPct = then && then.poc > 0 ? Math.round(((now.poc - then.poc) / then.poc) * 10000) / 100 : null;
  const pos = px > now.vah ? 'ABOVE_VALUE' : px < now.val ? 'BELOW_VALUE' : px >= now.poc ? 'UPPER_VALUE' : 'LOWER_VALUE';
  return { poc: now.poc, vah: now.vah, val: now.val, lo: now.lo, hi: now.hi, ltp: px, pos, pocShiftPct, bars: bars.length };
}

/**
 * Does the volume profile back a trade in this direction?
 *   long:  price above the POC, and either above the value area (accepted higher) or the POC is not sinking
 *   short: the mirror image
 * Returns { pass: true | false | null, why } (null: not enough of today's tape yet).
 */
function profileAgrees(vp, isBull) {
  if (!vp) return { pass: null, why: 'needs 30 minutes of today\u2019s trading' };
  const shift = vp.pocShiftPct;
  const shiftTxt = shift === null ? '' : ` · POC ${shift > 0 ? 'rising' : shift < 0 ? 'falling' : 'flat'} ${shift > 0 ? '+' : ''}${shift}% in the last hour`;
  if (isBull) {
    if (vp.ltp <= vp.poc) return { pass: false, why: `price ${vp.ltp} is at or below the POC ${vp.poc}${shiftTxt}` };
    if (vp.pos === 'ABOVE_VALUE') return { pass: true, why: `price above the value area (${vp.val}–${vp.vah})${shiftTxt}` };
    if (shift !== null && shift < -0.05) return { pass: false, why: `above the POC ${vp.poc} but the POC is sinking${shiftTxt}` };
    return { pass: true, why: `price above the POC ${vp.poc}, inside the value area${shiftTxt}` };
  }
  if (vp.ltp >= vp.poc) return { pass: false, why: `price ${vp.ltp} is at or above the POC ${vp.poc}${shiftTxt}` };
  if (vp.pos === 'BELOW_VALUE') return { pass: true, why: `price below the value area (${vp.val}–${vp.vah})${shiftTxt}` };
  if (shift !== null && shift > 0.05) return { pass: false, why: `below the POC ${vp.poc} but the POC is climbing${shiftTxt}` };
  return { pass: true, why: `price below the POC ${vp.poc}, inside the value area${shiftTxt}` };
}

module.exports = { volumeProfile, profileAgrees, buildProfile };
