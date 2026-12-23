"""The entry-time backtest on real option premiums (Groww's 5-minute candles of the actual at-the-money contracts).

Every trade: buy the call (bull) or put (bear) of the stock at the entry time, at the open of that 5-minute candle; exit the moment the
premium is +TARGET points above the entry (checked on each candle's high), or at the stop, or after 60 minutes at the last candle's close.
A candle that touches both the stop and the target counts as the stop. Costs are applied as a share of the premium on each side.

Run:  python option_sim.py <cache folder>
"""
import json
import os
import re
import sys

import numpy as np
import pandas as pd

CACHE = sys.argv[1]
T = pd.read_csv(os.path.join(CACHE, "trades_with_contracts.csv"))
T = T[T["contract"].notna()].copy()
HOLD_MIN = 60
TARGETS = (5, 10)            # premium points
STOPS = {"stop -5 pts": 5.0, "no stop": None}
COSTS = {"gross": 0.0, "1% each way": 0.01, "2% each way": 0.02}
TIMES = {"09:30": 3, "09:45": 6, "10:00": 9, "10:15": 12, "10:30": 15, "11:00": 21, "11:30": 27, "12:00": 33, "12:30": 39, "13:00": 45, "13:30": 51, "14:00": 57}


def load(contract, day):
    f = os.path.join(CACHE, "candles", f"{re.sub('[^A-Za-z0-9.-]', '_', contract)}__{day}.json")
    if not os.path.exists(f):
        return None
    rows = json.load(open(f))
    if not rows:
        return None
    df = pd.DataFrame(rows, columns=["t", "o", "h", "l", "c", "v", "oi"][:len(rows[0])])
    # Groww sends exchange time as plain text with no zone ("2026-11-03T09:15:00"): that is IST already
    df["t"] = pd.to_datetime(df["t"], unit="s", utc=True).dt.tz_convert("Asia/Kolkata") if pd.api.types.is_numeric_dtype(df["t"]) else pd.to_datetime(df["t"]).dt.tz_localize("Asia/Kolkata")
    return df.sort_values("t").reset_index(drop=True)


def run(df, entry_label, target, stop):
    """-> dict(entry, result_points, minutes_to_target or None, reached, stopped) or None when there is no usable candle."""
    hh, mm = map(int, entry_label.split(":"))
    start = df["t"].dt.normalize().iloc[0] + pd.Timedelta(hours=hh, minutes=mm)
    after = df[(df["t"] >= start) & (df["t"] <= start + pd.Timedelta(minutes=HOLD_MIN))]
    if after.empty or (after["t"].iloc[0] - start) > pd.Timedelta(minutes=15):
        return None                                      # nothing traded within 15 minutes of the entry time: no fill
    entry = float(after["o"].iloc[0])
    if entry <= 0:
        return None
    res, reached_min = None, None
    for r in after.itertuples():
        mins = int((r.t - start).total_seconds() // 60) + 5
        if res is None:
            if stop is not None and r.l <= entry - stop:
                res = -stop                              # the cautious reading: a candle touching both counts as the stop
            elif r.h >= entry + target:
                res, reached_min = target, mins
        if reached_min is None and r.h >= entry + target:
            reached_min = mins
    last = float(after["c"].iloc[-1])
    return {"entry": entry, "pts": res if res is not None else last - entry, "reached": reached_min is not None, "mins": reached_min, "stopped": res is not None and res < 0, "last_pts": last - entry}


rows = []
for r in T.itertuples():
    df = load(r.contract, r.day)
    if df is None:
        continue
    for target in TARGETS:
        for sname, stop in STOPS.items():
            out = run(df, r.time, target, stop)
            if out:
                rows.append({"time": r.time, "side": r.side, "sym": r.sym, "day": r.day, "target": target, "stop": sname, **out})
R = pd.DataFrame(rows)
R.to_csv(os.path.join(CACHE, "option_results.csv"), index=False)
print(f"trades with a contract {len(T)} | with candles and a fill: {R[(R.target == 5) & (R.stop == 'no stop')].shape[0]}")
base = R[(R.target == 5) & (R.stop == "no stop")]
print(f"entry premium: median Rs {base['entry'].median():.1f}, quartiles {base['entry'].quantile(.25):.1f} to {base['entry'].quantile(.75):.1f}; "
      f"share with premium >= Rs 20: {100 * (base['entry'] >= 20).mean():.0f}%")

pd.set_option("display.width", 220)
pd.set_option("display.max_columns", 30)
for side, name in (("bull", "CALLS on the top-3 bulls"), ("bear", "PUTS on the top-3 bears")):
    for target in TARGETS:
        print(f"\n=== {name}: exit the moment the premium is +{target} points (else after 60 min) ===")
        out = []
        for lab in TIMES:
            x = R[(R.time == lab) & (R.side == side) & (R.target == target)]
            ns, ws = x[x.stop == "no stop"], x[x.stop == "stop -5 pts"]
            if ns.empty:
                continue
            row = {"enter": lab, "fills": len(ns), "median premium": round(ns["entry"].median(), 1), f"reach +{target} pts": f"{round(100 * ns['reached'].mean())}%",
                   "median min": ns.loc[ns['reached'], 'mins'].median() if ns['reached'].any() else None, "stopped (-5)": f"{round(100 * ws['stopped'].mean())}%",
                   "avg pts, no stop": round(ns["pts"].mean(), 2), "avg pts, stop -5": round(ws["pts"].mean(), 2)}
            for cname, c in COSTS.items():
                if c:
                    net = ns["pts"] - c * ns["entry"] * 2          # a share of the premium paid on the way in and again on the way out
                    row[f"net {cname}"] = round(net.mean(), 2)
            out.append(row)
        print(pd.DataFrame(out).to_string(index=False))

print("\n=== all entry times together, per trade (points of premium) ===")
for side in ("bull", "bear"):
    for target in TARGETS:
        ns = R[(R.side == side) & (R.target == target) & (R.stop == "no stop")]
        ws = R[(R.side == side) & (R.target == target) & (R.stop == "stop -5 pts")]
        se = ns["pts"].std() / np.sqrt(len(ns))
        print(f"{side:4s} target +{target}: fills {len(ns)}, reached {100 * ns['reached'].mean():.0f}%, avg {ns['pts'].mean():+.2f} pts +/- {1.96 * se:.2f} (no stop) | {ws['pts'].mean():+.2f} with a -5 stop | "
              f"net of 1% each way {np.mean(ns['pts'] - 0.02 * ns['entry']):+.2f}, of 2% {np.mean(ns['pts'] - 0.04 * ns['entry']):+.2f}")
print("\npremium bands (target +5, no stop): how often +5 points is reached by premium size")
b = R[(R.target == 5) & (R.stop == "no stop")].copy()
b["band"] = pd.cut(b["entry"], [0, 10, 20, 40, 80, 1e9], labels=["< 10", "10-20", "20-40", "40-80", "> 80"])
print(b.groupby("band", observed=True).agg(n=("pts", "size"), reached=("reached", "mean"), avg_pts=("pts", "mean")).round(2).to_string())
