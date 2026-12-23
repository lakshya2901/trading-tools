"""The scalper's NIFTY signals traded on the real at-the-money weekly option (call for a long, put for a short), with Groww's real
1-minute premiums. Exits in option points: target, stop (a minute that touches both counts as the stop), time stop, 15:15.
Costs per trade at one lot: brokerage Rs 20 an order, STT 0.15% of the sell premium, exchange 0.03503% each side, GST 18% on
brokerage and exchange charges, stamp 0.003% on the buy, and 0.15 points of spread each side."""
import json
import os
import re
import sys
from dataclasses import replace
from datetime import date, timedelta

import numpy as np
import pandas as pd

sys.path.insert(0, ".")
import groww as G  # noqa: E402
from engine import Cfg, prepare, run  # noqa: E402

LOT = 65
CACHE = "cache"
os.makedirs(f"{CACHE}/opt", exist_ok=True)


def cached(name, fn):
    f = os.path.join(CACHE, name)
    if os.path.exists(f):
        return json.load(open(f))
    v = fn()
    json.dump(v, open(f, "w"))
    return v


def cost_pts(entry, exit_):
    brok = 40 / LOT
    exch = 0.0003503 * (entry + exit_)
    gst = 0.18 * (brok + exch)
    return brok + exch + gst + 0.0015 * exit_ + 0.00003 * entry + 0.30


def main():
    G.login()
    df = prepare(pd.read_pickle("data/NIFTY_1m.pkl"), 1)
    days = sorted(set(df.index.date))
    cut = days[int(len(days) * 2 / 3)]
    exps = sorted(set(cached("exp_2026.json", lambda: (G.get("/historical/expiries", exchange="NSE", underlying_symbol="NIFTY", year=2026).get("payload") or {}).get("expiries") or [])))
    exps = [date.fromisoformat(e) for e in exps]
    base = Cfg(target=20, stop=15, time_bars=15)
    sets = {"FULL": run(df, base), "FULL + 15-min EMA": run(df, replace(base, htf=True)), "coin-flip side (FULL's times)": run(df, replace(base, random_dir=True))}
    need = {}
    for name, T in sets.items():
        for t in T:
            d = t["t"].date()
            ex = next((e for e in exps if e >= d), None)
            if ex is None:
                continue
            strike = int(round(df["close"].iloc[t["i"]] / 50.0) * 50)
            sym = f"NSE-NIFTY-{ex.strftime('%d%b%y')}-{strike}-{'CE' if t['side'] == 1 else 'PE'}"
            t.update(sym=sym, expiry=str(ex), dte=(ex - d).days)
            need[(sym, str(d))] = 1
    print(f"option candle files needed: {len(need)}", flush=True)
    got = 0
    for k, (sym, d) in enumerate(sorted(need)):
        f = f"opt/{re.sub('[^A-Za-z0-9-]', '_', sym)}__{d}.json"
        if not os.path.exists(os.path.join(CACHE, f)):
            cached(f, lambda: G.candles(sym, "FNO", f"{d} 09:15:00", f"{d} 15:30:00", "1minute")[0])
        got += 1
        if got % 100 == 0:
            print(f"  {got}/{len(need)}", flush=True)
    rows = []
    for name, T in sets.items():
        for t in T:
            if "sym" not in t:
                continue
            d = str(t["t"].date())
            bars = json.load(open(os.path.join(CACHE, f"opt/{re.sub('[^A-Za-z0-9-]', '_', t['sym'])}__{d}.json")))
            if not bars:
                continue
            ob = pd.DataFrame([b[:5] for b in bars], columns=["t", "o", "h", "l", "c"])
            ob["t"] = pd.to_datetime(ob["t"])
            entry_t = (t["t"] + pd.Timedelta(minutes=1)).tz_localize(None)
            ob = ob[ob["t"] >= entry_t].reset_index(drop=True)
            if ob.empty or (ob["t"].iloc[0] - entry_t) > pd.Timedelta(minutes=2):
                continue
            e = float(ob["o"].iloc[0])
            for tgt, stp, mins in ((5, 5, 15), (10, 5, 15), (10, 10, 20), (5, 3, 10)):
                res, how, j = None, "time", 0
                for j in range(min(len(ob), mins)):
                    r = ob.iloc[j]
                    if r["t"].hour * 60 + r["t"].minute > 555 + 360:
                        j -= 1
                        break
                    if r["l"] <= e - stp:
                        res, how = -stp if r["o"] > e - stp else r["o"] - e, "stop"
                        break
                    if r["h"] >= e + tgt:
                        res, how = tgt if r["o"] < e + tgt else r["o"] - e, "target"
                        break
                if res is None:
                    res = float(ob["c"].iloc[max(0, j)]) - e
                rows.append({"set": name, "rule": f"+{tgt} / -{stp}, {mins} min", "day": d, "oos": t["t"].date() >= cut, "dte": t["dte"], "premium": e,
                             "pts": res, "net": res - cost_pts(e, e + res), "how": how})
    R = pd.DataFrame(rows)
    R.to_csv("option_results.csv", index=False)
    pd.set_option("display.width", 220)
    out = []
    for (s, rule), g in R.groupby(["set", "rule"], sort=False):
        for part, x in (("in-sample", g[~g.oos]), ("UNSEEN", g[g.oos])):
            se = x["net"].std(ddof=1) / np.sqrt(len(x))
            out.append({"signals": s, "exit rule (option pts)": rule, "period": part, "trades": len(x), "win%": round(100 * (x.pts > 0).mean()),
                        "target hit%": round(100 * (x.how == "target").mean()), "avg pts gross": round(x.pts.mean(), 2), "avg pts NET": round(x.net.mean(), 2),
                        "+/-": round(1.96 * se, 2), "median premium": round(x.premium.median())})
    print(pd.DataFrame(out).to_string(index=False))
    x = R[(R.set == "FULL") & (R.rule == "+10 / -5, 15 min")]
    print("\ncost per round trip at 1 lot, median:", round((x.pts - x.net).median(), 2), "option points")
    print("FULL +10/-5 by days to expiry:", {int(k): round(v, 2) for k, v in x.groupby(x.dte.clip(upper=4))["net"].mean().items()}, "(4 = 4 or more)")


if __name__ == "__main__":
    main()
