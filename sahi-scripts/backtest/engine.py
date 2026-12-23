"""The confluence indicator, bar by bar, exactly as the SahiScript version runs it on a chart.

Three roles must agree before a signal is drawn:
  1. Regime   - should I look for longs or shorts?   200 EMA and/or market structure (BOS / CHoCH), optional higher-timeframe EMA
  2. Location - is price at a place worth acting?    a fresh order block, session VWAP, or a previous-day level (high, low, close)
  3. Trigger  - is now the moment?                    Supertrend flip, RSI divergence, or a volume spike in the trade's direction

Everything is causal: a swing point is known only once `piv` bars have closed after it, an order block only once structure breaks,
and a signal only on a closed candle. Nothing here looks at a later bar, so the chart never redraws a past signal.

The trade a signal implies (used by the backtest and by the indicator's on-chart statistics):
  entry at the next candle's open; stop below the zone or the recent swing (above for shorts) with a small ATR buffer;
  targets at 1R and 2R (R = entry - stop); a candle that reaches both stop and target counts as the stop; anything still open
  is closed at the exit time (15:15 by default).
"""
from dataclasses import dataclass, field, replace

import numpy as np
import pandas as pd


@dataclass(frozen=True)
class Cfg:
    # regime
    regime: str = "both"              # "ema", "structure", "both", "none"
    ema_len: int = 200
    piv: int = 5                      # bars each side of a swing point
    htf: bool = False                 # also require the 60-minute EMA to agree
    htf_len: int = 50
    # location
    use_ob: bool = True
    use_vwap: bool = True
    use_levels: bool = True           # previous day's high, low and close
    need_location: bool = True
    ob_max_atr: float = 3.0           # an order block taller than this many ATRs is too vague to be a location
    ob_max_age: int = 150             # bars (two sessions of 5-minute candles)
    ob_fresh: bool = True             # only the first touch of a block counts
    touch_tol_atr: float = 0.25       # how close to VWAP or a level counts as a touch
    arm_bars: int = 3                 # a touch stays valid for this many candles, so the trigger may come a little later
    # trigger
    use_st: bool = True
    st_factor: float = 3.0
    st_atr: int = 10
    use_div: bool = True
    rsi_len: int = 14
    div_left: int = 5
    div_right: int = 2
    div_min: int = 5
    div_max: int = 60
    use_vol: bool = True
    vol_mult: float = 2.0
    vol_len: int = 20
    triggers_needed: int = 1
    candle_confirm: bool = True       # a long needs a green candle, a short a red one
    # filters
    start_min: int = 15               # minutes after 09:15 before the first signal (09:30)
    end_min: int = 330                # last signal at 14:45
    exit_min: int = 360               # close anything open at 15:15
    cooldown: int = 6                 # bars between two signals on the same side
    # risk
    sl_buffer_atr: float = 0.10
    sl_lookback: int = 5
    min_risk_atr: float = 0.25
    max_risk_atr: float = 3.0
    target_r: float = 2.0
    breakeven_at_1r: bool = False
    atr_len: int = 14


# ------------------------------------------------------------------------------------------------- indicators
def rma(x, n):
    out = np.full(len(x), np.nan)
    if len(x) < n:
        return out
    out[n - 1] = np.nanmean(x[:n])
    a = 1.0 / n
    for i in range(n, len(x)):
        out[i] = out[i - 1] + a * (x[i] - out[i - 1])
    return out


def ema(x, n):
    out = np.full(len(x), np.nan)
    if len(x) < n:
        return out
    out[n - 1] = np.mean(x[:n])                       # Pine seeds with the SMA of the first n values
    a = 2.0 / (n + 1)
    for i in range(n, len(x)):
        out[i] = out[i - 1] + a * (x[i] - out[i - 1])
    return out


def atr(h, l, c, n):
    tr = np.maximum(h - l, np.maximum(np.abs(h - np.r_[np.nan, c[:-1]]), np.abs(l - np.r_[np.nan, c[:-1]])))
    tr[0] = h[0] - l[0]
    return rma(tr, n)


def rsi(c, n):
    d = np.diff(c, prepend=np.nan)
    up, dn = np.where(d > 0, d, 0.0), np.where(d < 0, -d, 0.0)
    up[0] = dn[0] = np.nan
    au, ad = rma(np.nan_to_num(up[1:]), n), rma(np.nan_to_num(dn[1:]), n)
    au, ad = np.r_[np.nan, au], np.r_[np.nan, ad]
    with np.errstate(divide="ignore", invalid="ignore"):
        return np.where(ad == 0, 100.0, np.where(au == 0, 0.0, 100 - 100 / (1 + au / ad)))


def supertrend(h, l, c, factor, n):
    """TradingView's ta.supertrend: direction -1 is an uptrend, +1 a downtrend."""
    a = atr(h, l, c, n)
    hl2 = (h + l) / 2
    up, dn = hl2 - factor * a, hl2 + factor * a
    lower, upper = np.full(len(c), np.nan), np.full(len(c), np.nan)
    st, dirn = np.full(len(c), np.nan), np.full(len(c), np.nan)
    for i in range(len(c)):
        if np.isnan(a[i]):
            continue
        pl = lower[i - 1] if i and not np.isnan(lower[i - 1]) else 0.0
        pu = upper[i - 1] if i and not np.isnan(upper[i - 1]) else 0.0
        lower[i] = up[i] if (up[i] > pl or c[i - 1] < pl) else pl
        upper[i] = dn[i] if (dn[i] < pu or c[i - 1] > pu) else pu
        if i == 0 or np.isnan(a[i - 1]):
            dirn[i] = 1
        elif st[i - 1] == upper[i - 1]:
            dirn[i] = -1 if c[i] > upper[i] else 1
        else:
            dirn[i] = 1 if c[i] < lower[i] else -1
        st[i] = lower[i] if dirn[i] == -1 else upper[i]
    return st, dirn


def pivots(x, left, right, high=True):
    """Value at bar i when bar i-right is a confirmed pivot (strictly beyond its neighbours, like ta.pivothigh), else nan."""
    out = np.full(len(x), np.nan)
    for i in range(left + right, len(x)):
        p = i - right
        v = x[p]
        if np.isnan(v):
            continue
        w = x[p - left:p + right + 1]
        if high:
            if v == np.nanmax(w) and np.sum(w == v) == 1:
                out[i] = v
        else:
            if v == np.nanmin(w) and np.sum(w == v) == 1:
                out[i] = v
    return out


# ------------------------------------------------------------------------------------------------- the engine
@dataclass
class Trade:
    side: int
    sig_i: int
    entry_i: int
    entry: float
    stop: float
    risk: float
    target: float
    reasons: tuple
    exit_i: int = -1
    exit: float = np.nan
    r: float = np.nan
    hit1r: bool = False
    how: str = ""


def run(df: pd.DataFrame, cfg: Cfg, htf_ema: np.ndarray | None = None):
    """df: one stock's 5-minute candles (IST index). Returns (signals, trades)."""
    o, h, l, c, v = (df[k].to_numpy(float) for k in ("open", "high", "low", "close", "volume"))
    n = len(c)
    idx = df.index
    mins = (idx.hour * 60 + idx.minute - 555).to_numpy()
    day = np.asarray(idx.date)
    new_day = np.r_[True, day[1:] != day[:-1]]
    A = atr(h, l, c, cfg.atr_len)
    E = ema(c, cfg.ema_len)
    ST, SD = supertrend(h, l, c, cfg.st_factor, cfg.st_atr)
    R = rsi(c, cfg.rsi_len)
    volsma = pd.Series(v).rolling(cfg.vol_len).mean().shift(1).to_numpy()
    PH, PL = pivots(h, cfg.piv, cfg.piv, True), pivots(l, cfg.piv, cfg.piv, False)
    RPL = pivots(R, cfg.div_left, cfg.div_right, False)
    RPH = pivots(R, cfg.div_left, cfg.div_right, True)
    # session VWAP and the previous day's levels
    vw = np.full(n, np.nan)
    pdh = pdl = pdc = np.nan
    PDH, PDL, PDC = np.full(n, np.nan), np.full(n, np.nan), np.full(n, np.nan)
    cum_pv = cum_v = 0.0
    dh, dl = -np.inf, np.inf
    for i in range(n):
        if new_day[i]:
            if i:
                pdh, pdl, pdc = dh, dl, c[i - 1]
            cum_pv = cum_v = 0.0
            dh, dl = -np.inf, np.inf
        tp = (h[i] + l[i] + c[i]) / 3
        cum_pv += tp * v[i]
        cum_v += v[i]
        vw[i] = cum_pv / cum_v if cum_v > 0 else tp
        dh, dl = max(dh, h[i]), min(dl, l[i])
        PDH[i], PDL[i], PDC[i] = pdh, pdl, pdc

    trend = 0
    sh = sl_ = np.nan
    sh_i = sl_i = -1
    sh_broken = sl_broken = True
    bull_obs, bear_obs = [], []          # [top, bottom, created_i, used]
    last_long_loc = last_short_loc = -10 ** 9
    last_long_sig = last_short_sig = -10 ** 9
    long_loc_kind, short_loc_kind = "", ""
    long_ob_bottom = short_ob_top = np.nan
    prev_rpl = prev_rph = None           # (bar index of the pivot, rsi value, price)
    signals, trades = [], []
    events = []                          # structure events, for the chart and the checks
    for i in range(n):
        a = A[i]
        # ---------------------------------------------------- swing points (confirmed piv bars later)
        if not np.isnan(PH[i]):
            sh, sh_i, sh_broken = PH[i], i - cfg.piv, False
        if not np.isnan(PL[i]):
            sl_, sl_i, sl_broken = PL[i], i - cfg.piv, False
        # ---------------------------------------------------- structure breaks and order blocks
        if not sh_broken and c[i] > sh:
            kind = "CHoCH" if trend == -1 else "BOS"
            trend, sh_broken = 1, True
            events.append((i, kind, 1, sh))
            lo, hi, j0 = l[i - 1], h[i - 1], i - 1
            if i - sh_i > 1:                                   # the lowest candle of the leg into the break (at most 300 back)
                seg = l[max(sh_i + 1, i - 300):i]
                k = i - 1 - int(np.argmin(seg[::-1]))
                lo, hi, j0 = l[k], h[k], k
            if not np.isnan(a) and (hi - lo) <= cfg.ob_max_atr * a:
                bull_obs.append([hi, lo, i, False])
        if not sl_broken and c[i] < sl_:
            kind = "CHoCH" if trend == 1 else "BOS"
            trend, sl_broken = -1, True
            events.append((i, kind, -1, sl_))
            lo, hi, j0 = l[i - 1], h[i - 1], i - 1
            if i - sl_i > 1:
                seg = h[max(sl_i + 1, i - 300):i]
                k = i - 1 - int(np.argmax(seg[::-1]))
                lo, hi, j0 = l[k], h[k], k
            if not np.isnan(a) and (hi - lo) <= cfg.ob_max_atr * a:
                bear_obs.append([hi, lo, i, False])
        if np.isnan(a):
            continue
        tol = cfg.touch_tol_atr * a
        # ---------------------------------------------------- location
        loc_long, loc_short, kinds_l, kinds_s = False, False, [], []
        ob_bot_l, ob_top_s = np.nan, np.nan
        if cfg.use_ob:
            keep = []
            for ob in bull_obs:
                top, bot, ci, used = ob
                if c[i] < bot or i - ci > cfg.ob_max_age:      # broken or stale: gone
                    continue
                if i > ci and l[i] <= top and c[i] >= bot and not (cfg.ob_fresh and used):
                    loc_long = True
                    kinds_l.append("OB")
                    ob_bot_l = bot if np.isnan(ob_bot_l) else min(ob_bot_l, bot)
                    ob[3] = True
                keep.append(ob)
            bull_obs = keep[-10:]
            keep = []
            for ob in bear_obs:
                top, bot, ci, used = ob
                if c[i] > top or i - ci > cfg.ob_max_age:
                    continue
                if i > ci and h[i] >= bot and c[i] <= top and not (cfg.ob_fresh and used):
                    loc_short = True
                    kinds_s.append("OB")
                    ob_top_s = top if np.isnan(ob_top_s) else max(ob_top_s, top)
                    ob[3] = True
                keep.append(ob)
            bear_obs = keep[-10:]
        if cfg.use_vwap and mins[i] >= 15:                      # VWAP needs a few candles of the day first
            if l[i] <= vw[i] + tol and c[i] > vw[i]:
                loc_long = True
                kinds_l.append("VWAP")
            if h[i] >= vw[i] - tol and c[i] < vw[i]:
                loc_short = True
                kinds_s.append("VWAP")
        if cfg.use_levels and not np.isnan(PDH[i]):
            for lev, name in ((PDH[i], "PDH"), (PDL[i], "PDL"), (PDC[i], "PDC")):
                if l[i] <= lev + tol and c[i] > lev:
                    loc_long = True
                    kinds_l.append(name)
                if h[i] >= lev - tol and c[i] < lev:
                    loc_short = True
                    kinds_s.append(name)
        if loc_long:
            last_long_loc, long_loc_kind, long_ob_bottom = i, "+".join(dict.fromkeys(kinds_l)), ob_bot_l
        if loc_short:
            last_short_loc, short_loc_kind, short_ob_top = i, "+".join(dict.fromkeys(kinds_s)), ob_top_s
        armed_long = i - last_long_loc < cfg.arm_bars
        armed_short = i - last_short_loc < cfg.arm_bars
        # ---------------------------------------------------- regime
        ema_l, ema_s = (c[i] > E[i], c[i] < E[i]) if not np.isnan(E[i]) else (False, False)
        if cfg.regime == "ema":
            reg_l, reg_s = ema_l, ema_s
        elif cfg.regime == "structure":
            reg_l, reg_s = trend == 1, trend == -1
        elif cfg.regime == "both":
            reg_l, reg_s = ema_l and trend == 1, ema_s and trend == -1
        else:
            reg_l = reg_s = True
        if cfg.htf and htf_ema is not None:
            hv = htf_ema[i]
            reg_l = reg_l and not np.isnan(hv) and c[i] > hv
            reg_s = reg_s and not np.isnan(hv) and c[i] < hv
        # ---------------------------------------------------- triggers
        trg_l, trg_s = [], []
        if cfg.use_st and i and not np.isnan(SD[i - 1]):
            if SD[i] == -1 and SD[i - 1] == 1:
                trg_l.append("ST")
            if SD[i] == 1 and SD[i - 1] == -1:
                trg_s.append("ST")
        if cfg.use_div:
            if not np.isnan(RPL[i]):
                p = i - cfg.div_right
                if prev_rpl is not None and cfg.div_min <= p - prev_rpl[0] <= cfg.div_max and R[p] > prev_rpl[1] and l[p] < prev_rpl[2]:
                    trg_l.append("DIV")
                prev_rpl = (p, R[p], l[p])
            if not np.isnan(RPH[i]):
                p = i - cfg.div_right
                if prev_rph is not None and cfg.div_min <= p - prev_rph[0] <= cfg.div_max and R[p] < prev_rph[1] and h[p] > prev_rph[2]:
                    trg_s.append("DIV")
                prev_rph = (p, R[p], h[p])
        if cfg.use_vol and not np.isnan(volsma[i]) and v[i] > cfg.vol_mult * volsma[i] and h[i] > l[i]:
            pos = (c[i] - l[i]) / (h[i] - l[i])
            if c[i] > o[i] and pos >= 0.5:
                trg_l.append("VOL")
            if c[i] < o[i] and pos <= 0.5:
                trg_s.append("VOL")
        # ---------------------------------------------------- signal
        in_time = cfg.start_min <= mins[i] <= cfg.end_min
        for side, reg, armed, trg, last_sig in ((1, reg_l, armed_long, trg_l, last_long_sig), (-1, reg_s, armed_short, trg_s, last_short_sig)):
            if not (in_time and reg and len(trg) >= cfg.triggers_needed):
                continue
            if cfg.need_location and not armed:
                continue
            if cfg.candle_confirm and ((side == 1 and c[i] <= o[i]) or (side == -1 and c[i] >= o[i])):
                continue
            if i - last_sig < cfg.cooldown:
                continue
            ref = c[i]                                             # what the chart knows when the signal is drawn
            if side == 1:
                swing = np.min(l[max(0, i - cfg.sl_lookback + 1):i + 1])
                base = min(swing, long_ob_bottom) if armed and "OB" in long_loc_kind and not np.isnan(long_ob_bottom) else swing
                stop = base - cfg.sl_buffer_atr * a
                risk = ref - stop
            else:
                swing = np.max(h[max(0, i - cfg.sl_lookback + 1):i + 1])
                base = max(swing, short_ob_top) if armed and "OB" in short_loc_kind and not np.isnan(short_ob_top) else swing
                stop = base + cfg.sl_buffer_atr * a
                risk = stop - ref
            if risk < cfg.min_risk_atr * a:                        # a stop this close is noise: widen it to the floor
                risk = cfg.min_risk_atr * a
                stop = ref - risk if side == 1 else ref + risk
            if risk > cfg.max_risk_atr * a:                        # too far away to be worth it
                continue
            loc_kind = (long_loc_kind if side == 1 else short_loc_kind) if armed or not cfg.need_location else ""
            entry = o[i + 1] if i + 1 < n else np.nan              # filled at the next candle's open (none yet on the last candle)
            t = Trade(side, i, i + 1, entry, stop, risk, entry + side * cfg.target_r * risk, (tuple(trg), loc_kind, cfg.regime))
            trades.append(t)
            signals.append(i)
            if side == 1:
                last_long_sig = i
            else:
                last_short_sig = i
    # ---------------------------------------------------- outcomes
    for t in trades:
        if np.isnan(t.entry):
            continue                                               # not filled yet: no outcome
        stop = t.stop
        for j in range(t.entry_i, n):
            if day[j] != day[t.entry_i] or mins[j] > cfg.exit_min:
                k = j - 1
                t.exit_i, t.exit, t.how = k, c[k], "time"
                break
            if t.side == 1:
                if l[j] <= stop:
                    px = min(o[j], stop)
                    t.exit_i, t.exit, t.how = j, px, "stop" if stop < t.entry else "breakeven"
                    break
                if h[j] >= t.entry + t.risk:
                    t.hit1r = True
                if h[j] >= t.target:
                    t.exit_i, t.exit, t.how = j, max(o[j], t.target), "target"
                    break
            else:
                if h[j] >= stop:
                    px = max(o[j], stop)
                    t.exit_i, t.exit, t.how = j, px, "stop" if stop > t.entry else "breakeven"
                    break
                if l[j] <= t.entry - t.risk:
                    t.hit1r = True
                if l[j] <= t.target:
                    t.exit_i, t.exit, t.how = j, min(o[j], t.target), "target"
                    break
            if cfg.breakeven_at_1r and t.hit1r:
                stop = t.entry
            if mins[j] == cfg.exit_min:
                t.exit_i, t.exit, t.how = j, c[j], "time"
                break
        else:
            t.exit_i, t.exit, t.how = n - 1, c[n - 1], "time"
        t.r = t.side * (t.exit - t.entry) / t.risk
    return signals, trades, events
