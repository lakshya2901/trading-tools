"""When is the best time to act on the Smart Money list? A backtest on the underlying stocks.

For every session and every entry time, rank the F&O stocks as Smart Money does (move since the open divided by the
stock's usual daily range, bulls and bears apart), take the top 3 of each side, and enter at the NEXT bar's open:
a bull is a long (a call), a bear a short (a put). Exit at a target, a stop, or after the hold time. A bar that
touches both the target and the stop counts as the stop (the cautious reading).

It tests the stock, not an option: no premium history exists for expired strikes, so theta, IV and spread are not in it.
Run:  python entry_times.py <path to market-lab/data/bars/5m> <path to fno-sectors.json> <output folder>
"""
import json
import os
import sys
from collections import defaultdict

import numpy as np
import pandas as pd

BARS, FNO, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(OUT, exist_ok=True)
ENTRIES = {"09:30": 3, "09:45": 6, "10:00": 9, "10:15": 12, "10:30": 15, "11:00": 21, "11:30": 27, "12:00": 33, "12:30": 39, "13:00": 45, "13:30": 51, "14:00": 57}
HOLD = 12                                   # bars of 5 minutes: 60 minutes at most
STOP = 0.5                                  # percent
TARGETS = (0.5, 0.75, 1.0, 1.5)             # percent in the stock
TOP = 3
NB = 75                                     # bars in a full session

# ---------------------------------------------------------------------------------------------------------- load
days = defaultdict(dict)                    # day -> sym -> (o, h, l, c, v)
for sym in json.load(open(FNO)):
    f = os.path.join(BARS, sym + ".pkl")
    if not os.path.exists(f):
        continue
    df = pd.read_pickle(f)
    df.index = df.index.tz_convert("Asia/Kolkata")
    df = df.between_time("09:15", "15:25")
    for d, g in df.groupby(df.index.date):
        if len(g) >= 70:
            a = g[["open", "high", "low", "close", "volume"]].to_numpy(float)
            days[d][sym] = tuple(a[:NB, i] for i in range(5))
sessions = sorted(days)
print(f"{len(sessions)} sessions, {sessions[0]} to {sessions[-1]}, {len(set(s for d in days.values() for s in d))} stocks")

# usual daily range (%), the average of the last 20 sessions' (high - low) / close, as Smart Money uses it
rng = defaultdict(dict)
hist = defaultdict(list)
for d in sessions:
    for s, (o, h, l, c, v) in days[d].items():
        if len(hist[s]) >= 15:
            rng[d][s] = float(np.mean(hist[s][-20:]))
    for s, (o, h, l, c, v) in days[d].items():
        hist[s].append((h.max() - l.min()) / c[-1] * 100)


def simulate(o, h, l, c, k, direction, target):
    """The exit-at-target rule, with a stop and without one.
    Returns: result with the stop, result with no stop (target or the time exit), minutes to the target (None if never reached),
    the return at the time exit, the best move in favour, the worst move against."""
    entry = o[k]
    last = min(k + HOLD, 73) - 1
    mfe = mae = 0.0
    with_stop = None
    t_hit = None
    for i in range(k, last + 1):
        fav = (h[i] / entry - 1) * 100 if direction > 0 else (entry / l[i] - 1) * 100
        adv = (1 - l[i] / entry) * 100 if direction > 0 else (h[i] / entry - 1) * 100
        mfe, mae = max(mfe, fav), max(mae, adv)
        if with_stop is None:
            if adv >= STOP:
                with_stop = -STOP                       # the cautious reading: a bar touching both counts as the stop
            elif fav >= target:
                with_stop = target
        if t_hit is None and fav >= target:
            t_hit = (i - k + 1) * 5                     # the bar that touches the target ends at this many minutes
    exit_ret = direction * (c[last] / entry - 1) * 100
    no_stop = target if t_hit is not None else exit_ret
    return (with_stop if with_stop is not None else exit_ret), no_stop, t_hit, exit_ret, mfe, mae


def picks(d, k, mode):
    rows = []
    for s, (o, h, l, c, v) in days[d].items():
        r = rng[d].get(s)
        if not r:
            continue
        fo = (c[k - 1] / o[0] - 1) * 100
        if mode == "flow":                                  # a proxy for order flow: volume on rising bars, and price against VWAP
            tv = v[:k].sum()
            if tv <= 0:
                continue
            up = v[:k][c[:k] >= o[:k]].sum() / tv
            vw = (((h[:k] + l[:k] + c[:k]) / 3) * v[:k]).sum() / tv
            ok = (fo > 0 and up >= 0.55 and c[k - 1] > vw) or (fo <= 0 and up <= 0.45 and c[k - 1] < vw)
            if not ok:
                continue
        rows.append((s, fo, fo / r))
    bulls = sorted([x for x in rows if x[1] > 0], key=lambda x: -x[2])[:TOP]
    bears = sorted([x for x in rows if x[1] <= 0], key=lambda x: x[2])[:TOP]
    return bulls, bears


# --------------------------------------------------------------------------------------------------------- run
trades, base = [], defaultdict(list)
for mode in ("structure", "flow"):
    for label, k in ENTRIES.items():
        for d in sessions:
            bulls, bears = picks(d, k, mode)
            for side, lst, direction in (("bull", bulls, 1), ("bear", bears, -1)):
                for s, fo, dp in lst:
                    o, h, l, c, v = days[d][s]
                    row = {"mode": mode, "time": label, "day": str(d), "sym": s, "side": side, "price": o[k], "disp": dp}
                    for t in TARGETS:
                        row[f"s{t}"], row[f"n{t}"], row[f"m{t}"], row["hold"], row["mfe"], row["mae"] = simulate(o, h, l, c, k, direction, t)
                    trades.append(row)
            if mode == "structure":                         # the same side, every stock: what blind entry would have done
                for s, (o, h, l, c, v) in days[d].items():
                    if s in rng[d]:
                        fo = (c[k - 1] / o[0] - 1) * 100
                        direction = 1 if fo > 0 else -1
                        base[(label, "bull" if fo > 0 else "bear")].append(simulate(o, h, l, c, k, direction, 0.75)[3])
T = pd.DataFrame(trades)
T.to_csv(os.path.join(OUT, "trades.csv"), index=False)


def table(mode, side, t):
    g = T[(T["mode"] == mode) & (T["side"] == side)]
    rows = []
    for label in ENTRIES:
        x = g[g["time"] == label]
        if not len(x):
            continue
        hit = x[f"m{t}"].notna()
        rows.append({"enter": label, "trades": len(x), f"reach +{t}% in 60m": f"{round(100 * hit.mean())}%", "median min to target": float(x[f"m{t}"].median()) if hit.any() else None,
                     "got it in 15m": f"{round(100 * (x[f'm{t}'] <= 15).mean())}%",
                     "avg/trade, target+stop": round(x[f"s{t}"].mean(), 3), "(+/-)": round(1.96 * x[f"s{t}"].std() / np.sqrt(len(x)), 3),
                     "avg/trade, target only": round(x[f"n{t}"].mean(), 3), "stopped (-0.5%)": f"{round(100 * (x[f's{t}'] <= -STOP + 1e-9).mean())}%"})
    return pd.DataFrame(rows)


pd.set_option("display.width", 240)
pd.set_option("display.max_columns", 30)
for mode in ("structure", "flow"):
    for side, name in (("bull", "BULLS -> long / call"), ("bear", "BEARS -> short / put")):
        for t in (0.5, 1.0):
            print(f"\n=== {mode.upper()} list, top {TOP} {name}: exit the moment the stock is +{t}% in your favour (else after 60 min); stop variant -{STOP}% ===")
            print(table(mode, side, t).to_string(index=False))

print("\n=== all entry times together: average result per trade with the +0.5% target and -0.5% stop, 95% margin ===")
for mode in ("structure", "flow"):
    for side in ("bull", "bear"):
        x = T[(T["mode"] == mode) & (T["side"] == side)]
        print(f"{mode:9s} {side}: trades {len(x)}, +0.5%/-0.5% rule {x['s0.5'].mean():+.3f}% +/- {1.96 * x['s0.5'].std() / np.sqrt(len(x)):.3f} | target-only (no stop) {x['n0.5'].mean():+.3f}% | +1.0% target+stop {x['s1.0'].mean():+.3f}% | plain 60-min hold {x['hold'].mean():+.3f}%")
print("\nmedian price of the picks: Rs", round(float(T["price"].median())), "| quartiles", [round(float(v)) for v in T["price"].quantile([.25, .75])])
