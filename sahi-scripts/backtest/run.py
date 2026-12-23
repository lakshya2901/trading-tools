"""Backtest the confluence indicator on every F&O stock's 5-minute candles, then compare it with simpler versions.

Settings are compared on the earlier sessions (in-sample); the best is then reported on the later sessions it never saw (out-of-sample).
Run:  python run.py <folder of 5-minute .pkl files> <fno-sectors.json> <output folder>
"""
import json
import os
import sys
from dataclasses import asdict, replace
from multiprocessing import Pool

import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(__file__))
from engine import Cfg, ema, run  # noqa: E402

BARS, FNO, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
TF = int(sys.argv[4]) if len(sys.argv) > 4 else 5          # candle size in minutes: 5, 15 or 30
ONLY = sys.argv[5].split("|") if len(sys.argv) > 5 else None
os.makedirs(OUT, exist_ok=True)
COST_PCT = 0.08            # round trip, % of price: brokerage, STT, exchange and GST on intraday equity, plus a little slippage


def load(sym):
    df = pd.read_pickle(os.path.join(BARS, sym + ".pkl"))
    df.index = df.index.tz_convert("Asia/Kolkata")
    df = df.between_time("09:15", "15:25")
    df = df[~df.index.duplicated()].dropna(subset=["open", "high", "low", "close"])
    df["volume"] = df["volume"].fillna(0)
    if TF > 5:                                   # build TF-minute candles from 09:15, the way the chart draws them
        mins = df.index.hour * 60 + df.index.minute - 555
        key = pd.Series(np.asarray(df.index.date).astype(str), index=df.index) + "|" + (mins // TF).astype(str)
        df = df.assign(_t=df.index)
        g = df.groupby(key.values, sort=False)
        df = pd.DataFrame({"open": g["open"].first(), "high": g["high"].max(), "low": g["low"].min(), "close": g["close"].last(),
                           "volume": g["volume"].sum(), "_t": g["_t"].first()})
        df = df.set_index(pd.DatetimeIndex(df["_t"])).drop(columns="_t").sort_index()
    return df


def htf_ema(df, n):
    """The 60-minute EMA of the last COMPLETED hour, for every 5-minute bar (what request.security(..., ema[1], lookahead_on) gives)."""
    mins = df.index.hour * 60 + df.index.minute - 555
    bucket = pd.Series(np.asarray(df.index.date).astype(str), index=df.index) + "-" + (mins // 60).astype(str)
    hourly = df["close"].groupby(bucket.values, sort=False).last()
    e = pd.Series(ema(hourly.to_numpy(float), n), index=hourly.index).shift(1)
    return bucket.map(e).to_numpy(float)


def work(args):
    sym, cfg = args
    try:
        df = load(sym)
        if len(df) < 600 // max(1, TF // 5):
            return []
        hv = htf_ema(df, cfg.htf_len) if cfg.htf else None
        _, trades, _ = run(df, cfg, hv)
    except Exception as e:  # one bad file must not stop the run
        return [{"sym": sym, "error": str(e)[:200]}]
    out = []
    for t in trades:
        if np.isnan(t.r):
            continue
        out.append({"sym": sym, "day": str(df.index[t.sig_i].date()), "time": df.index[t.sig_i].strftime("%H:%M"), "side": t.side, "entry": t.entry,
                    "stop": t.stop, "risk_pct": 100 * t.risk / t.entry, "r": t.r, "hit1r": t.hit1r, "how": t.how,
                    "trig": "+".join(t.reasons[0]), "loc": t.reasons[1]})
    return out


def stats(T):
    if not len(T):
        return {"trades": 0}
    r = T["r"].to_numpy()
    cost_r = COST_PCT / T["risk_pct"].to_numpy()
    net = r - cost_r
    gain, loss = net[net > 0].sum(), -net[net < 0].sum()
    se = net.std(ddof=1) / np.sqrt(len(net)) if len(net) > 1 else np.nan
    return {"trades": len(T), "per_day": round(len(T) / T["day"].nunique(), 1), "win%": round(100 * (r > 0).mean()), "reach_1R%": round(100 * T["hit1r"].mean()),
            "target%": round(100 * (T["how"] == "target").mean()), "stop%": round(100 * (T["how"] == "stop").mean()),
            "avg_R_gross": round(r.mean(), 3), "avg_R_net": round(net.mean(), 3), "+/-": round(1.96 * se, 3),
            "PF_net": round(gain / loss, 2) if loss > 0 else None, "risk%": round(T["risk_pct"].median(), 2)}


if __name__ == "__main__":
    syms = [s for s in json.load(open(FNO)) if os.path.exists(os.path.join(BARS, s + ".pkl"))]
    base = Cfg()
    configs = {
        "A. trigger only (no regime, no location)": replace(base, regime="none", need_location=False),
        "B. regime + trigger (no location)": replace(base, need_location=False),
        "C. FULL: regime + location + trigger": base,
        "regime = 200 EMA only": replace(base, regime="ema"),
        "regime = structure only": replace(base, regime="structure"),
        "regime = both + 60m EMA": replace(base, htf=True),
        "location = order block only": replace(base, use_vwap=False, use_levels=False),
        "location = VWAP only": replace(base, use_ob=False, use_levels=False),
        "location = previous-day levels only": replace(base, use_ob=False, use_vwap=False),
        "order blocks: any touch, not only the first": replace(base, ob_fresh=False),
        "trigger = Supertrend flip only": replace(base, use_div=False, use_vol=False),
        "trigger = RSI divergence only": replace(base, use_st=False, use_vol=False),
        "trigger = volume spike only": replace(base, use_st=False, use_div=False),
        "two triggers must agree": replace(base, triggers_needed=2),
        "location valid 1 bar": replace(base, arm_bars=1),
        "location valid 6 bars": replace(base, arm_bars=6),
        "swing size 3": replace(base, piv=3),
        "swing size 8": replace(base, piv=8),
        "target 1R": replace(base, target_r=1.0),
        "target 3R": replace(base, target_r=3.0),
        "stop to breakeven at 1R": replace(base, breakeven_at_1r=True),
        "no candle-colour check": replace(base, candle_confirm=False),
        "FULL + two triggers + target 3R": replace(base, triggers_needed=2, target_r=3.0),
        "FULL + entries before 12:15 only": replace(base, end_min=180),
        "FULL + before 12:15 + target 3R": replace(base, end_min=180, target_r=3.0),
    }
    if ONLY:
        configs = {k: v for k, v in configs.items() if any(o in k for o in ONLY)}
    sessions = None
    allres = {}
    with Pool(max(2, os.cpu_count() - 1)) as pool:
        for name, cfg in configs.items():
            rows = [r for part in pool.map(work, [(s, cfg) for s in syms]) for r in part]
            errs = [r for r in rows if "error" in r]
            T = pd.DataFrame([r for r in rows if "error" not in r])
            if sessions is None and len(T):
                sessions = sorted(T["day"].unique())
            allres[name] = T
            print(f"{name}: {len(T)} trades" + (f", {len(errs)} errors e.g. {errs[0]}" if errs else ""), flush=True)
    days = sorted(set().union(*[set(T["day"]) for T in allres.values() if len(T)]))
    cut = days[int(len(days) * 2 / 3)]
    print(f"\nsessions with trades: {len(days)} ({days[0]} to {days[-1]}); in-sample before {cut}, out-of-sample from {cut}")
    rows = []
    for name, T in allres.items():
        IS, OS = T[T["day"] < cut], T[T["day"] >= cut]
        rows.append({"variant": name, **{f"IS {k}": v for k, v in stats(IS).items() if k in ("trades", "win%", "avg_R_net", "+/-", "PF_net")},
                     **{f"OOS {k}": v for k, v in stats(OS).items() if k in ("trades", "win%", "avg_R_net", "+/-", "PF_net")}})
        T.to_csv(os.path.join(OUT, "trades_" + "".join(ch if ch.isalnum() else "_" for ch in name)[:60] + ".csv"), index=False)
    pd.set_option("display.width", 250)
    pd.set_option("display.max_columns", 20)
    print(pd.DataFrame(rows).to_string(index=False))
    full = allres["C. FULL: regime + location + trigger"]
    print("\nFULL confluence, all sessions:", stats(full))
    print("\nFULL by side:")
    for s, g in full.groupby("side"):
        print("  ", "long " if s == 1 else "short", stats(g))
    print("\nFULL by entry hour:")
    for hh, g in full.groupby(full["time"].str[:2]):
        print("  ", hh, stats(g))
    print("\nFULL by location kind (first kind listed):")
    for k, g in full.groupby(full["loc"].str.split("+").str[0]):
        print("  ", f"{k:6s}", stats(g))
    print("\nFULL by trigger:")
    for k, g in full.groupby("trig"):
        if len(g) >= 30:
            print("  ", f"{k:10s}", stats(g))
    json.dump({"cut": cut, "sessions": len(days), "cost_pct": COST_PCT}, open(os.path.join(OUT, "meta.json"), "w"))
