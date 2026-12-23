"""Trade Easy Scalper: the rules, bar by bar, exactly as the SahiScript version runs them.

A trend-pullback-continuation scalp for 1- to 3-minute charts of NIFTY, BANKNIFTY (their options) or liquid stocks:
  REGIME    fast EMA above slow EMA, the slow EMA rising, price above the session average price (VWAP; on an index, which has no
            volume, the average of the day's typical prices); optional higher-timeframe EMA
  PULLBACK  in the last few candles price came back to the slow EMA or the session average (within a fraction of ATR) and held
  TRIGGER   a candle closes above the previous candle's high, green, above the fast EMA (shorts: the mirror image)
  GUARDS    not too stretched from the session average, not in the first minutes, a cooldown, a daily cap
  EXIT      fixed target and stop in index points (the script converts option points with a delta), a time stop, square-off
Everything is causal: a signal uses only closed candles; the trade fills at the next candle's open.
"""
from dataclasses import dataclass

import numpy as np
import pandas as pd


@dataclass(frozen=True)
class Cfg:
    ema_fast: int = 9
    ema_slow: int = 21
    slope_bars: int = 3
    use_avg: bool = True              # price must be on the right side of the session average
    htf: bool = False                 # also the 15-minute EMA
    htf_min: int = 15
    htf_len: int = 20
    use_regime: bool = True
    use_pullback: bool = True
    pb_bars: int = 5
    pb_tol_atr: float = 0.25
    max_ext_atr: float = 2.5
    atr_len: int = 14
    start_min: int = 5                # 09:20
    end_min: int = 330                # last entry 14:45
    exit_min: int = 360               # square off 15:15
    skip_lunch: bool = False          # 11:30 - 13:00
    cooldown: int = 5
    max_day: int = 6
    target: float = 20.0              # index points
    stop: float = 15.0
    time_bars: int = 15
    random_dir: bool = False          # baseline: same entry times, a coin flip for the side
    mode: str = "pullback"            # "pullback" (trend continuation), "fade" (back to the session average), "orb" (opening range)
    band_k: float = 2.0               # fade: bands at the session average +/- k standard deviations of price around it
    fade_trend_atr: float = 0.15      # fade only when the slow EMA is flat: its slope per bar below this share of ATR
    orb_min: int = 15                 # orb: the opening range is the first orb_min minutes
    seed: int = 7


def ema(x, n):
    out = np.full(len(x), np.nan)
    if len(x) < n:
        return out
    out[n - 1] = x[:n].mean()
    a = 2 / (n + 1)
    for i in range(n, len(x)):
        out[i] = out[i - 1] + a * (x[i] - out[i - 1])
    return out


def rma(x, n):
    out = np.full(len(x), np.nan)
    if len(x) < n:
        return out
    out[n - 1] = x[:n].mean()
    for i in range(n, len(x)):
        out[i] = out[i - 1] + (x[i] - out[i - 1]) / n
    return out


def prepare(df, tf=1):
    """IST 1-minute candles -> tf-minute candles from 09:15, as the chart draws them."""
    df = df.copy()
    df.index = df.index.tz_convert("Asia/Kolkata")
    df = df.between_time("09:15", "15:29")
    if tf > 1:
        mins = df.index.hour * 60 + df.index.minute - 555
        key = pd.Series(np.asarray(df.index.date).astype(str), index=df.index) + "|" + (mins // tf).astype(str)
        df = df.assign(_t=df.index)
        g = df.groupby(key.values, sort=False)
        df = pd.DataFrame({"open": g["open"].first(), "high": g["high"].max(), "low": g["low"].min(), "close": g["close"].last(),
                           "volume": g["volume"].sum(), "_t": g["_t"].first()}).set_index("_t").sort_index()
        df.index = pd.DatetimeIndex(df.index)
    return df


def run(df, cfg: Cfg):
    o, h, l, c = (df[k].to_numpy(float) for k in ("open", "high", "low", "close"))
    v = df["volume"].fillna(0).to_numpy(float)
    n = len(c)
    idx = df.index
    mins = (idx.hour * 60 + idx.minute - 555).to_numpy()
    day = np.asarray(idx.date)
    new_day = np.r_[True, day[1:] != day[:-1]]
    tr = np.maximum(h - l, np.maximum(np.abs(h - np.r_[c[0], c[:-1]]), np.abs(l - np.r_[c[0], c[:-1]])))
    tr[0] = h[0] - l[0]
    A = rma(tr, cfg.atr_len)
    EF, ES = ema(c, cfg.ema_fast), ema(c, cfg.ema_slow)
    # session average price: VWAP when there is volume, otherwise the running mean of the typical price
    avg = np.full(n, np.nan)
    sd = np.full(n, np.nan)
    orh, orl = np.full(n, np.nan), np.full(n, np.nan)
    spv = sv = st = cnt = sq = 0.0
    oh = ol = np.nan
    for i in range(n):
        if new_day[i]:
            spv = sv = st = cnt = sq = 0.0
            oh, ol = -np.inf, np.inf
        tp = (h[i] + l[i] + c[i]) / 3
        spv += tp * v[i]
        sv += v[i]
        st += tp
        cnt += 1
        avg[i] = spv / sv if sv > 0 else st / cnt
        sq += (tp - avg[i]) ** 2
        sd[i] = np.sqrt(sq / cnt)
        if mins[i] < cfg.orb_min:
            oh, ol = max(oh, h[i]), min(ol, l[i])
        else:
            orh[i], orl[i] = oh, ol
    # the higher-timeframe EMA of the last completed htf candle
    hv = np.full(n, np.nan)
    if cfg.htf:
        bucket = pd.Series(np.asarray(idx.date).astype(str), index=idx) + "|" + (mins // cfg.htf_min).astype(str)
        closes = pd.Series(c, index=bucket.values).groupby(level=0, sort=False).last()
        e = pd.Series(ema(closes.to_numpy(float), cfg.htf_len), index=closes.index).shift(1)
        hv = bucket.map(e).to_numpy(float)
    rng = np.random.default_rng(cfg.seed)
    trades = []
    last_sig = -10 ** 9
    day_count = {}
    for i in range(1, n):
        a = A[i]
        if np.isnan(a) or np.isnan(ES[i]) or i < cfg.slope_bars:
            continue
        if not (cfg.start_min <= mins[i] <= cfg.end_min):
            continue
        if cfg.skip_lunch and 135 <= mins[i] < 225:
            continue
        if i - last_sig < cfg.cooldown or day_count.get(day[i], 0) >= cfg.max_day:
            continue
        sides = []
        if cfg.mode == "fade":
            flat = abs(ES[i] - ES[i - cfg.slope_bars]) / cfg.slope_bars < cfg.fade_trend_atr * a
            if flat and sd[i] > 0:
                lo_b, hi_b = avg[i] - cfg.band_k * sd[i], avg[i] + cfg.band_k * sd[i]
                if l[i] < lo_b and c[i] > lo_b and c[i] > o[i]:
                    sides.append(1)
                if h[i] > hi_b and c[i] < hi_b and c[i] < o[i]:
                    sides.append(-1)
        elif cfg.mode == "orb":
            if not np.isnan(orh[i]) and np.isfinite(orh[i]):
                if c[i] > orh[i] and c[i - 1] <= orh[i] and c[i] > avg[i]:
                    sides.append(1)
                if c[i] < orl[i] and c[i - 1] >= orl[i] and c[i] < avg[i]:
                    sides.append(-1)
        for side in ((1, -1) if cfg.mode == "pullback" else ()):
            if cfg.use_regime:
                if side == 1:
                    reg = EF[i] > ES[i] and ES[i] > ES[i - cfg.slope_bars] and (not cfg.use_avg or c[i] > avg[i])
                else:
                    reg = EF[i] < ES[i] and ES[i] < ES[i - cfg.slope_bars] and (not cfg.use_avg or c[i] < avg[i])
                if cfg.htf:
                    reg = reg and not np.isnan(hv[i]) and (c[i] > hv[i] if side == 1 else c[i] < hv[i])
                if not reg:
                    continue
            if cfg.use_pullback:
                lo, hi = max(0, i - cfg.pb_bars + 1), i + 1
                if side == 1:
                    pb = np.min(l[lo:hi]) <= ES[i] + cfg.pb_tol_atr * a or np.min(l[lo:hi]) <= avg[i] + cfg.pb_tol_atr * a
                    pb = pb and c[i] > ES[i]
                else:
                    pb = np.max(h[lo:hi]) >= ES[i] - cfg.pb_tol_atr * a or np.max(h[lo:hi]) >= avg[i] - cfg.pb_tol_atr * a
                    pb = pb and c[i] < ES[i]
                if not pb:
                    continue
            if side == 1:
                trig = c[i] > h[i - 1] and c[i] > o[i] and c[i] > EF[i]
            else:
                trig = c[i] < l[i - 1] and c[i] < o[i] and c[i] < EF[i]
            if not trig:
                continue
            if abs(c[i] - avg[i]) > cfg.max_ext_atr * a:
                continue
            sides.append(side)
        if len(sides) != 1 or i + 1 >= n or day[i + 1] != day[i]:
            continue
        side = sides[0]
        if cfg.random_dir:
            side = 1 if rng.random() < 0.5 else -1
        last_sig = i
        day_count[day[i]] = day_count.get(day[i], 0) + 1
        trades.append({"i": i, "t": idx[i], "side": side})
    # outcomes in index points
    for t in trades:
        i = t["i"]
        e = o[i + 1]
        tgt, stp = e + t["side"] * cfg.target, e - t["side"] * cfg.stop
        res, how, k = None, "time", i + 1
        for j in range(i + 1, min(n, i + 1 + cfg.time_bars)):
            k = j
            if day[j] != day[i] or mins[j] > cfg.exit_min:
                k = j - 1
                break
            if t["side"] == 1:
                if l[j] <= stp:
                    res, how = min(o[j], stp) - e, "stop"
                    break
                if h[j] >= tgt:
                    res, how = max(o[j], tgt) - e, "target"
                    break
            else:
                if h[j] >= stp:
                    res, how = e - max(o[j], stp), "stop"
                    break
                if l[j] <= tgt:
                    res, how = e - min(o[j], tgt), "target"
                    break
            if mins[j] >= cfg.exit_min:
                break
        if res is None:
            res = t["side"] * (c[k] - e)
        t.update(entry=e, pts=res, how=how, exit_i=k, mins_held=int((idx[k] - idx[i + 1]).total_seconds() // 60) + 1)
    return trades
