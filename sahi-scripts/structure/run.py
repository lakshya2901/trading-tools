"""Backtest the price-structure and order-block / FVG buy-sell rules on every F&O stock's candles.
Run: python run.py <5-minute .pkl folder> <fno-sectors.json> <candle minutes: 5 or 15> [swing]"""
import json
import os
import sys
from dataclasses import replace
from multiprocessing import Pool

import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from engine import Cfg, run  # noqa: E402

BARS, FNO, TF = sys.argv[1], sys.argv[2], int(sys.argv[3])
COST_PCT = 0.08


def load(sym):
    df = pd.read_pickle(os.path.join(BARS, sym + ".pkl"))
    df.index = df.index.tz_convert("Asia/Kolkata")
    df = df.between_time("09:15", "15:25")
    df = df[~df.index.duplicated()].dropna(subset=["open", "high", "low", "close"])
    if TF > 5:
        mins = df.index.hour * 60 + df.index.minute - 555
        key = pd.Series(np.asarray(df.index.date).astype(str), index=df.index) + "|" + (mins // TF).astype(str)
        df = df.assign(_t=df.index)
        g = df.groupby(key.values, sort=False)
        df = pd.DataFrame({"open": g["open"].first(), "high": g["high"].max(), "low": g["low"].min(), "close": g["close"].last(),
                           "_t": g["_t"].first()}).set_index("_t").sort_index()
        df.index = pd.DatetimeIndex(df.index)
    return df


def work(args):
    sym, cfg = args
    try:
        T, _ = run(load(sym), cfg)
    except Exception as e:
        return [{"error": f"{sym}: {e}"}]
    return [{"sym": sym, "day": str(t["t"].date()), "side": t["side"], "r": t["r"], "risk_pct": t["risk_pct"], "how": t["how"], "why": t["why"]}
            for t in T if not np.isnan(t.get("r", np.nan))]


def stats(T):
    if not len(T):
        return {"n": 0}
    r = T["r"].to_numpy()
    net = r - COST_PCT / T["risk_pct"].to_numpy()
    se = net.std(ddof=1) / np.sqrt(len(net))
    gain, loss = net[net > 0].sum(), -net[net < 0].sum()
    return {"n": len(T), "win%": round(100 * (r > 0).mean()), "R gross": round(r.mean(), 3), "R net": round(net.mean(), 3), "+/-": round(1.96 * se, 3),
            "PF": round(gain / loss, 2) if loss else None}


if __name__ == "__main__":
    syms = [s for s in json.load(open(FNO)) if os.path.exists(os.path.join(BARS, s + ".pkl"))]
    sw = int(sys.argv[4]) if len(sys.argv) > 4 else (2 if TF <= 5 else 3)
    S = Cfg(strategy="structure", swing=sw)
    Z = Cfg(strategy="zones", swing=sw)
    variants = {
        "STRUCTURE: break + retest (BOS and CHoCH)": S,
        "  S: retest after CHoCH only": replace(S, signal_on="choch"),
        "  S: retest after BOS only": replace(S, signal_on="bos"),
        "  S: retest within 10 candles": replace(S, retest_bars=10),
        "  S: target 1R": replace(S, target_r=1.0),
        "  S: target 3R": replace(S, target_r=3.0),
        "  S: coin-flip side (same times)": replace(S, coin_flip=True),
        "ZONES: order block or FVG, with the trend": Z,
        "  Z: order blocks only": replace(Z, use_fvg=False),
        "  Z: FVGs only": replace(Z, use_ob=False),
        "  Z: only where OB and FVG overlap": replace(Z, need_both=True),
        "  Z: FVGs at least 0.3 ATR": replace(Z, min_gap_atr=0.3),
        "  Z: without the trend filter": replace(Z, trend_filter=False),
        "  Z: target 1R": replace(Z, target_r=1.0),
        "  Z: target 3R": replace(Z, target_r=3.0),
        "  Z: coin-flip side (same times)": replace(Z, coin_flip=True),
    }
    res = {}
    with Pool(max(2, os.cpu_count() - 1)) as pool:
        for name, cfg in variants.items():
            rows = [r for part in pool.map(work, [(s, cfg) for s in syms]) for r in part]
            errs = [r for r in rows if "error" in r]
            res[name] = pd.DataFrame([r for r in rows if "error" not in r])
            if errs:
                print(name, "errors:", len(errs), errs[0])
    days = sorted(set().union(*[set(T["day"]) for T in res.values() if len(T)]))
    cut = days[int(len(days) * 2 / 3)]
    out = []
    for name, T in res.items():
        a, b = stats(T[T["day"] < cut]), stats(T[T["day"] >= cut])
        out.append({"variant": name, "IS n": a["n"], "IS win%": a.get("win%"), "IS R net": a.get("R net"), "OOS n": b["n"], "OOS win%": b.get("win%"),
                    "OOS R gross": b.get("R gross"), "OOS R net": b.get("R net"), "+/-": b.get("+/-"), "OOS PF": b.get("PF")})
    pd.set_option("display.width", 250)
    pd.set_option("display.max_columns", 20)
    print(f"{TF}-minute candles, swing {sw}, {len(syms)} stocks, {len(days)} sessions; in-sample before {cut}; cost {COST_PCT}% a round trip; R per trade")
    print(pd.DataFrame(out).to_string(index=False))
    for name in ("STRUCTURE: break + retest (BOS and CHoCH)", "ZONES: order block or FVG, with the trend"):
        T = res[name]
        print(f"\n{name}: by side", {("long" if k == 1 else "short"): stats(g)["R net"] for k, g in T.groupby("side")},
              "| median stop", round(T["risk_pct"].median(), 2), "% of price | signals per stock per day", round(len(T) / len(syms) / len(days), 2))
        res[name].to_csv(f"trades_{TF}m_{'structure' if 'STRUCT' in name else 'zones'}.csv", index=False)
