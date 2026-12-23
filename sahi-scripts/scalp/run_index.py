"""Index-level backtest of the scalper on NIFTY and BANKNIFTY 1-minute candles (and 3-minute built from them)."""
import sys
from dataclasses import replace

import numpy as np
import pandas as pd

sys.path.insert(0, ".")
from engine import Cfg, prepare, run  # noqa: E402

DELTA = 0.5
COST = {"NIFTY": 1.3, "BANKNIFTY": 2.9}      # option points per round trip, 1 lot: brokerage, STT, exchange, GST, stamp, spread


def stats(T, name):
    if not T:
        return {"trades": 0}
    d = pd.DataFrame(T)
    opt = DELTA * d["pts"] - COST[name]
    se = opt.std(ddof=1) / np.sqrt(len(d)) if len(d) > 1 else np.nan
    return {"trades": len(d), "per_day": round(len(d) / d["t"].dt.date.nunique(), 1), "win%": round(100 * (d["pts"] > 0).mean()),
            "target%": round(100 * (d["how"] == "target").mean()), "stop%": round(100 * (d["how"] == "stop").mean()),
            "idx_pts": round(d["pts"].mean(), 2), "opt_pts_net": round(opt.mean(), 2), "+/-": round(1.96 * se, 2),
            "min_held": round(d["mins_held"].mean(), 1)}


def table(name, df1, variants, cut):
    rows = []
    for label, tf, cfg in variants:
        T = run(prepare(df1, tf), cfg)
        IS = [t for t in T if t["t"].date() < cut]
        OS = [t for t in T if t["t"].date() >= cut]
        a, b = stats(IS, name), stats(OS, name)
        rows.append({"variant": label, "IS n": a.get("trades"), "IS win%": a.get("win%"), "IS idx pts": a.get("idx_pts"), "IS opt pts net": a.get("opt_pts_net"),
                     "OOS n": b.get("trades"), "OOS/day": b.get("per_day"), "OOS win%": b.get("win%"), "OOS idx pts": b.get("idx_pts"),
                     "OOS opt pts net": b.get("opt_pts_net"), "+/-": b.get("+/-"), "held min": b.get("min_held")})
    return pd.DataFrame(rows)


if __name__ == "__main__":
    pd.set_option("display.width", 250)
    pd.set_option("display.max_columns", 20)
    for name, k in (("NIFTY", 1), ("BANKNIFTY", 3)):
        df1 = pd.read_pickle(f"data/{name}_1m.pkl")
        days = sorted(set(df1.index.tz_convert("Asia/Kolkata").date))
        cut = days[int(len(days) * 2 / 3)]
        T, S = 20 * k, 15 * k
        base = Cfg(target=T, stop=S, time_bars=15)
        variants = [
            ("A. trigger only", 1, replace(base, use_regime=False, use_pullback=False)),
            ("B. regime + trigger", 1, replace(base, use_pullback=False)),
            ("C. FULL (regime+pullback+trigger)", 1, base),
            ("C but coin-flip side (same times)", 1, replace(base, random_dir=True)),
            ("FULL + 15-min EMA", 1, replace(base, htf=True)),
            ("FULL, skip 11:30-13:00", 1, replace(base, skip_lunch=True)),
            (f"FULL, target {10 * k} stop {10 * k}, 10 min", 1, replace(base, target=10 * k, stop=10 * k, time_bars=10)),
            (f"FULL, target {20 * k} stop {20 * k}, 20 min", 1, replace(base, stop=20 * k, time_bars=20)),
            (f"FULL, target {30 * k} stop {15 * k}, 30 min", 1, replace(base, target=30 * k, time_bars=30)),
            ("FULL on 3-min, 45 min", 3, replace(base, time_bars=15)),
            ("FULL on 3-min + 15-min EMA", 3, replace(base, time_bars=15, htf=True)),
            ("FADE: band 2 sd, flat market", 1, replace(base, mode="fade")),
            ("FADE: band 2.5 sd", 1, replace(base, mode="fade", band_k=2.5)),
            ("FADE: coin-flip side", 1, replace(base, mode="fade", random_dir=True)),
            ("ORB 15-min, close beyond + avg", 1, replace(base, mode="orb", max_day=2)),
            ("ORB on 3-min", 3, replace(base, mode="orb", max_day=2)),
        ]
        print(f"\n######## {name}: {len(days)} sessions, in-sample before {cut}; target {T} / stop {S} index points unless stated;"
              f" option points = {DELTA} x index points - {COST[name]} cost")
        print(table(name, df1, variants, cut).to_string(index=False))
