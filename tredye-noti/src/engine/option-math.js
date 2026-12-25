'use strict';

/**
 * Black-Scholes for NSE stock options (European-style pricing is the market convention for them):
 * price, delta, gamma and the implied volatility that reproduces a market premium.
 * r = 6.5 % (roughly the Indian T-bill rate); no dividend yield. Time is in years.
 */

const R = 0.065;

function normCdf(x) {
  // Abramowitz & Stegun 7.1.26 (error < 1.5e-7), enough for option work
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

function normPdf(x) {
  return Math.exp(-(x * x) / 2) / Math.sqrt(2 * Math.PI);
}

/** { price, delta, gamma } of a call (isCall) or put; sigma is annual volatility as a fraction (0.25 = 25 %). */
function bs(S, K, T, sigma, isCall, r = R) {
  if (!(S > 0) || !(K > 0)) return null;
  if (!(T > 0) || !(sigma > 0)) {
    const intrinsic = Math.max(0, isCall ? S - K : K - S);
    return { price: intrinsic, delta: isCall ? (S > K ? 1 : 0) : S < K ? -1 : 0, gamma: 0 };
  }
  const sq = sigma * Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + (sigma * sigma) / 2) * T) / sq;
  const d2 = d1 - sq;
  const df = Math.exp(-r * T);
  const price = isCall ? S * normCdf(d1) - K * df * normCdf(d2) : K * df * normCdf(-d2) - S * normCdf(-d1);
  return { price, delta: isCall ? normCdf(d1) : normCdf(d1) - 1, gamma: normPdf(d1) / (S * sq) };
}

/** The volatility (fraction) at which Black-Scholes gives `premium`; null when no volatility does (below intrinsic, etc.). */
function impliedVol(premium, S, K, T, isCall, r = R) {
  if (!(premium > 0) || !(T > 0)) return null;
  const intrinsic = Math.max(0, isCall ? S - K * Math.exp(-r * T) : K * Math.exp(-r * T) - S);
  if (premium < intrinsic - 1e-9) return null;
  let lo = 0.005;
  let hi = 5;
  if (bs(S, K, T, hi, isCall, r).price < premium) return null;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (bs(S, K, T, mid, isCall, r).price > premium) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

/** Years from `nowMs` to 15:30 IST on the expiry day (`expiryMs` is that moment), never below 30 minutes. */
function yearsTo(expiryMs, nowMs = Date.now()) {
  return Math.max(30 * 60000, expiryMs - nowMs) / (365 * 86400000);
}

module.exports = { bs, impliedVol, yearsTo, normCdf, R };
