"""Trade Easy's price structure (market-lab/sm/structure.py + smc.py) made causal and turned into buy / sell rules, bar by bar,
exactly as the two SahiScript indicators run them.

Structure, as Trade Easy reads it:
  swing      a high equal to the highest of the n candles each side (lows: the lowest); known n candles later
  BOS/CHoCH  a close beyond the last confirmed swing: with the running trend a BOS, against it a CHoCH; each swing breaks once
  OB         for each break, the last opposite-colour candle in the 14 candles before it (bull break: the last red candle)
  FVG        candle i's low above candle i-2's high (bullish gap) or its high below candle i-2's low (bearish)

Buy / sell rules added on top:
  STRUCTURE  break and retest: after a break, the first candle within `retest_bars` that comes back to the broken level (within a
             little ATR) and closes back beyond it in the break's direction, in the break's colour
  OB / FVG   the first touch of an untested order block or unfilled FVG whose direction matches the structure trend, on a candle
             that touches the zone, holds it (closes inside or beyond) and closes in the trade's colour

A signal is drawn on a closed candle and fills at the next open; stop beyond the zone (or the retest candle) with an ATR buffer,
target 2R, square-off at 15:15.
"""
from dataclasses import dataclass

import numpy as np
import pandas as pd


@dataclass(frozen=True)
class Cfg:
    strategy: str = "structure"       # "structure" (break and retest) or "zones" (order block / FVG)
    swing: int = 2                    # Trade Easy: 2 on 1- and 5-minute charts, 3 on longer ones
    retest_bars: int = 20
    retest_tol_atr: float = 0.2
    signal_on: str = "both"           # structure: "bos", "choch" or "both"
    use_ob: bool = True
    use_fvg: bool = True
    need_both: bool = False           # zones: only where an order block and an FVG overlap
    zone_age: int = 150
    trend_filter: bool = True
    min_gap_atr: float = 0.0          # zones: ignore FVGs smaller than this many ATR
    coin_flip: bool = False
    seed: int = 11
    start_min: int = 15
    end_min: int = 330
    exit_min: int = 360
    cooldown: int = 3
    sl_buffer_atr: float = 0.1
    min_risk_atr: float = 0.25
    max_risk_atr: float = 3.0
    target_r: float = 2.0
    atr_len: int = 14


def rma(x, n):
    out = np.full(len(x), np.nan)
    if len(x) < n:
        return out
    out[n - 1] = x[:n].mean()
    for i in range(n, len(x)):
        out[i] = out[i - 1] + (x[i] - out[i - 1]) / n
    return out


def run(df, cfg: Cfg):
    o, h, l, c = (df[k].to_numpy(float) for k in ("open", "high", "low", "close"))
    n = len(c)
    idx = df.index
    mins = (idx.hour * 60 + idx.minute - 555).to_numpy()
    day = np.asarray(idx.date)
    tr = np.maximum(h - l, np.maximum(np.abs(h - np.r_[c[0], c[:-1]]), np.abs(l - np.r_[c[0], c[:-1]])))
    tr[0] = h[0] - l[0]
    A = rma(tr, cfg.atr_len)
    s = cfg.swing
    rng = np.random.default_rng(cfg.seed)
    trend = 0
    hi_px = lo_px = np.nan
    hi_id = lo_id = -1                # the bar of the swing: each swing breaks once
    used_hi = used_lo = -2
    retests = []                      # [dir, level, break_bar, done]
    obs, gaps = [], []                # [dir, lo, hi, made_bar, used]
    events, trades = [], []
    last_sig = -10 ** 9
    for i in range(n):
        # ---- swings confirmed at this bar (the window ends here), highs first as Trade Easy lists them
        p = i - s
        if p >= s:
            if h[p] == h[p - s:p + s + 1].max():
                hi_px, hi_id = h[p], p
            if l[p] == l[p - s:p + s + 1].min():
                lo_px, lo_id = l[p], p
        # ---- structure break (one per bar, bullish checked first)
        brk = 0
        if hi_id >= 0 and c[i] > hi_px and used_hi != hi_id:
            kind = "CHoCH" if trend < 0 else "BOS"
            trend, used_hi, brk = 1, hi_id, 1
            events.append((i, kind, 1, hi_px))
            retests.append([1, hi_px, i, False, kind])
        elif lo_id >= 0 and c[i] < lo_px and used_lo != lo_id:
            kind = "CHoCH" if trend > 0 else "BOS"
            trend, used_lo, brk = -1, lo_id, -1
            events.append((i, kind, -1, lo_px))
            retests.append([-1, lo_px, i, False, kind])
        if brk:                                               # its order block: the last opposite-colour candle before the move
            for m in range(i - 1, max(i - 15, 0), -1):
                if (c[m] < o[m]) if brk > 0 else (c[m] > o[m]):
                    obs.append([brk, l[m], h[m], i, False])
                    break
        if i >= 2:                                            # a new fair value gap
            if l[i] > h[i - 2]:
                gaps.append([1, h[i - 2], l[i], i, False])
            elif h[i] < l[i - 2]:
                gaps.append([-1, h[i], l[i - 2], i, False])
        a = A[i]
        if np.isnan(a):
            continue
        # ---- signals
        cand = []                                             # (side, stop base, why)
        if cfg.strategy == "structure":
            keep = []
            for r in retests:
                d, lev, bi, done, kind = r
                if done or i - bi > cfg.retest_bars or (d != trend):
                    continue                                  # used, too old, or structure has turned
                if i > bi:
                    tol = cfg.retest_tol_atr * a
                    if d > 0 and l[i] <= lev + tol and c[i] > lev and c[i] > o[i]:
                        if cfg.signal_on in ("both", kind.lower()):
                            cand.append((1, l[i], f"retest of {kind} up"))
                        r[3] = True
                    elif d < 0 and h[i] >= lev - tol and c[i] < lev and c[i] < o[i]:
                        if cfg.signal_on in ("both", kind.lower()):
                            cand.append((-1, h[i], f"retest of {kind} down"))
                        r[3] = True
                    elif (d > 0 and c[i] < lev - tol) or (d < 0 and c[i] > lev + tol):
                        r[3] = True                           # closed back through the level: the break failed
                keep.append(r)
            retests = keep[-6:]
        else:
            for zs, name, on in ((obs, "order block", cfg.use_ob), (gaps, "FVG", cfg.use_fvg)):
                keep = []
                for z in zs:
                    d, lo, hi, mb, used = z
                    if i - mb > cfg.zone_age:
                        continue
                    if (d > 0 and c[i] < lo) or (d < 0 and c[i] > hi):
                        continue                              # broken (order block) or filled through (FVG)
                    if name == "FVG" and (d > 0 and l[i] <= lo or d < 0 and h[i] >= hi):
                        continue                              # filled
                    if i > mb and not used:
                        touch = (l[i] <= hi and c[i] >= lo) if d > 0 else (h[i] >= lo and c[i] <= hi)
                        if touch:
                            z[4] = True
                            colour = c[i] > o[i] if d > 0 else c[i] < o[i]
                            big = name != "FVG" or (hi - lo) >= cfg.min_gap_atr * a
                            if on and colour and big and (not cfg.trend_filter or d == trend):
                                cand.append((d, lo if d > 0 else hi, name))
                    keep.append(z)
                zs[:] = keep[-12:]
            if cfg.need_both and cand:                         # only where both kinds touched together
                kinds = {w for _, _, w in cand}
                cand = cand if {"order block", "FVG"} <= kinds else []
        sides = {sd for sd, _, _ in cand}
        if len(sides) != 1 or not (cfg.start_min <= mins[i] <= cfg.end_min) or i - last_sig < cfg.cooldown:
            continue
        side = sides.pop()
        base = min(b for sd, b, _ in cand if sd == side) if side > 0 else max(b for sd, b, _ in cand if sd == side)
        why = " + ".join(dict.fromkeys(w for sd, _, w in cand if sd == side))
        if cfg.coin_flip:
            side = 1 if rng.random() < 0.5 else -1
            base = l[i] if side > 0 else h[i]
        stop = base - side * cfg.sl_buffer_atr * a
        risk = (c[i] - stop) * side
        if risk < cfg.min_risk_atr * a:
            risk = cfg.min_risk_atr * a
            stop = c[i] - side * risk
        if risk > cfg.max_risk_atr * a:
            continue
        last_sig = i
        trades.append({"i": i, "t": idx[i], "side": side, "stop": stop, "risk": risk, "why": why})
    # ---- outcomes: fill at the next open, stop / 2R / 15:15
    for t in trades:
        i = t["i"]
        if i + 1 >= n or day[i + 1] != day[i]:
            t["r"] = np.nan
            continue
        e = o[i + 1]
        sd, stp, rk = t["side"], t["stop"], t["risk"]
        tgt = e + sd * cfg.target_r * rk
        r = None
        k = i + 1
        for j in range(i + 1, n):
            if day[j] != day[i] or mins[j] > cfg.exit_min:
                k = j - 1
                break
            k = j
            if (sd > 0 and l[j] <= stp) or (sd < 0 and h[j] >= stp):
                r = sd * ((min(o[j], stp) if sd > 0 else max(o[j], stp)) - e) / rk
                t["how"] = "stop"
                break
            if (sd > 0 and h[j] >= tgt) or (sd < 0 and l[j] <= tgt):
                r = sd * ((max(o[j], tgt) if sd > 0 else min(o[j], tgt)) - e) / rk
                t["how"] = "target"
                break
            if mins[j] >= cfg.exit_min:
                break
        if r is None:
            r = sd * (c[k] - e) / rk
            t["how"] = "time"
        t.update(entry=e, r=r, risk_pct=100 * rk / e)
    return trades, events
