"""What a stock's news is likely to do to its price, learned from what the same kind of news did before.

For every stock the news of the last three days is grouped (results, orders, deals, regulatory...) and read as one score.
That score and the kind of news are matched with every similar case in the saved filings of the last six months, and the
forecast is the average of what those stocks did next, measured against Nifty and from the close before the news. It is
therefore a statement about the past ("this kind of news was followed by +1.4% on average, 61% of the time up, in 140
cases"), not a prediction of this stock's own future, and it knows nothing about price, results already expected, or the market.
The model check on the last 30 days of news, which it had not seen, is shown with every list.
"""
import bisect
import math
import re
import time
import warnings
from datetime import datetime, timedelta

import numpy as np
import pandas as pd

from . import market as M
from . import rotation as RO

H = 10                  # sessions followed after the first session that trades the news (0..H)
K = 15                  # how strongly a thin group of cases is pulled towards the bigger group it belongs to
BUCKETS = (("Strongly negative", -9.0, -0.5), ("Negative", -0.5, -0.2), ("No clear view", -0.2, 0.2), ("Positive", 0.2, 0.5), ("Strongly positive", 0.5, 9.0))
THEMES = (
    ("Orders", r"order|contract|bagging|awarded|tender|letter of award"),
    ("Deals", r"acqui|merger|amalgamation|demerger|scheme of|joint venture|tie[- ]?up|agreement|stake|restructur|takeover|subsidiary"),
    ("Buyback & dividend", r"buy ?back|dividend|bonus|stock split|sub-?division"),
    ("Fundraising & ratings", r"fund ?raising|fundraise|preferential|qip|rights issue|credit rating|rating|ncd|debenture|warrant"),
    ("Regulatory & legal", r"insolvency|litigation|penalty|fraud|default|arrest|sebi|show[- ]cause|order passed|action\(s\)|court|tribunal|raid|investigation|fine"),
    ("People", r"resign|ceo|cfo|managing director|appoint|change in management|cessation|auditor"),
    ("Results", r"financial result|outcome of board|integrated filing|quarter|results|earnings|profit|revenue|ebitda|net loss"),
    ("Operations", r"capacity|commence|production|plant|monthly business|strike|fire|shutdown|recall|usfda|disruption|launch|approval"),
)
_TH = [(n, re.compile(p, re.I)) for n, p in THEMES]
_M = {"key": None, "model": None}


def bucket(s):
    for name, lo, hi in BUCKETS:
        if lo <= s < hi or (hi >= 9 and s >= lo):
            return name
    return "No clear view"


def theme(kind, text=""):
    t = f"{kind or ''} {text or ''}"
    for n, rx in _TH:
        if rx.search(t):
            return n
    return "Other updates"


def _paths():
    """Abnormal move (stock minus Nifty, in %) from the close before a session to the close h sessions later, for each stock and session."""
    nf = RO.R["hist"].get("^NSEI")
    if nf is None:
        return None
    return {d: c for d, c in zip(nf.index, nf["close"].to_numpy(float))}


def _path(sym, d0, nfc):
    df = RO.R["hist"].get(sym)
    if df is None:
        return None
    ts = pd.Timestamp(d0)
    if ts not in df.index:
        return None
    i = df.index.get_loc(ts)
    if i < 1:
        return None
    c, idx = df["close"].to_numpy(float), df.index
    n0 = nfc.get(idx[i - 1])
    out = np.full(H + 1, np.nan)
    for h in range(H + 1):
        j = i + h
        if j >= len(c):
            break
        nj = nfc.get(idx[j])
        if n0 and nj:
            out[h] = ((c[j] / c[i - 1] - 1) - (nj / n0 - 1)) * 100
    if abs(out[0]) > 40:                  # almost surely a split or bonus the data did not adjust
        return None
    return out


def _stat(mat):
    """Per horizon: cases, mean, middle, the quarter points, and the share that went up."""
    n = (~np.isnan(mat)).sum(axis=0)
    with np.errstate(all="ignore"), warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)           # a horizon nobody reached yet is an empty column: its numbers are NaN, and never used
        return {"n": n, "mean": np.nanmean(mat, axis=0), "med": np.nanmedian(mat, axis=0), "p25": np.nanpercentile(mat, 25, axis=0),
                "p75": np.nanpercentile(mat, 75, axis=0), "hit": np.nanmean(np.where(np.isnan(mat), np.nan, mat > 0), axis=0)}


def _units():
    """One case per (stock, first session that trades the news): its score, its kind and what the stock did next."""
    nfc = _paths()
    if nfc is None:
        return []
    by = {}
    for x in RO.R["ann"]:
        if not RO.can_move_a_stock(x) or x["sym"] not in RO.R["base"] or RO.R["base"][x["sym"]]["b20"] < RO.MIN_CR:
            continue
        d0 = RO._reaction_day(x["t"])
        if d0 is None:
            continue
        by.setdefault((x["sym"], d0), []).append(x)
    out = []
    for (sym, d0), xs in by.items():
        p = _path(sym, d0, nfc)
        if p is None:
            continue
        sc = [x["score"] for x in xs if x["score"] != 0]
        s = float(np.mean(sc)) if sc else 0.0
        best = max(xs, key=lambda x: (abs(x["score"]), x["t"]))
        out.append({"sym": sym, "d0": d0, "score": s, "bucket": bucket(s), "theme": theme(best["kind"], best["title"]), "path": p})
    return out


def _build(units):
    cells, buckets = {}, {}
    for u in units:
        cells.setdefault((u["bucket"], u["theme"]), []).append(u["path"])
        buckets.setdefault(u["bucket"], []).append(u["path"])
    return {"cells": {k: _stat(np.array(v)) for k, v in cells.items() if len(v) >= 3}, "buckets": {k: _stat(np.array(v)) for k, v in buckets.items() if len(v) >= 3}}


def _estimate(m, b, th, h):
    """(expected move %, cases used, share up, quarter points) for this kind of news h sessions after its first session."""
    bs, cs = m["buckets"].get(b), m["cells"].get((b, th))
    if bs is None:
        return None
    h = min(max(h, 0), H)
    nb, mb = int(bs["n"][h]), float(bs["mean"][h])
    if cs is not None and cs["n"][h] >= 3:
        nc, mc = int(cs["n"][h]), float(cs["mean"][h])
        e = (nc * mc + K * mb) / (nc + K)
        src = cs if nc >= 25 else bs
        return {"e": e, "n": nc, "n_bucket": nb, "hit": float(src["hit"][h]), "p25": float(src["p25"][h]), "p75": float(src["p75"][h]), "cell": True}
    return {"e": mb, "n": nb, "n_bucket": nb, "hit": float(bs["hit"][h]), "p25": float(bs["p25"][h]), "p75": float(bs["p75"][h]), "cell": False}


def model():
    """The history, built once for a while: every case, the averages, and a check on the newest cases it was not trained on."""
    key = (len(RO.R["ann"]), len(RO.R["hist"]), int(time.time() // 600))
    if _M["key"] == key and _M["model"]:
        return _M["model"]
    units = _units()
    if len(units) < 200:
        return None
    ld = RO.live_day()
    cut = ld - timedelta(days=30)
    train, test = [u for u in units if u["d0"] < cut], [u for u in units if u["d0"] >= cut and u["d0"] < ld]
    m = _build(units)
    chk = {"n": 0}
    if len(train) > 200 and test:
        mt = _build(train)
        hits, ups, downs, calls = 0, [], [], 0
        for u in test:
            r = _estimate(mt, u["bucket"], u["theme"], 0)
            a = u["path"][0]
            if r is None or abs(r["e"]) < 0.3 or np.isnan(a):
                continue
            calls += 1
            hits += (r["e"] > 0) == (a > 0)
            (ups if r["e"] > 0 else downs).append(a)
        if calls >= 20:
            chk = {"n": calls, "acc": round(100 * hits / calls), "avg_up": round(float(np.mean(ups)), 2) if ups else None,
                   "avg_down": round(float(np.mean(downs)), 2) if downs else None, "from": str(cut), "to": str(ld)}
    m["cases"], m["check"], m["from"] = len(units), chk, str(min(u["d0"] for u in units))
    _M.update(key=key, model=m)
    return m


# ----------------------------------------------------------------------------------------------------- per stock
def _impact_label(s):
    return "Strongly positive" if s >= .5 else "Positive" if s >= .2 else "Strongly negative" if s <= -.5 else "Negative" if s <= -.2 else "No clear view"


def _confidence(n):
    return "High" if n >= 80 else "Medium" if n >= 30 else "Low"


def _ctx():
    S = RO.sessions_ahead()
    return {"S": S, "target": RO.target_session(), "live": RO._live()[0], "model": model(), "f": RO.fraction()}


def _forecast(sym, ctx, full=False):
    nw = RO.R["news"].get(sym)
    m, S = ctx["model"], ctx["S"]
    if not nw or m is None or sym not in RO.R["base"]:
        return None
    items = nw["items"]
    scored = [x for x in items if x["score"] != 0]
    pool = scored or [x for x in items if RO.can_move_a_stock(x)]
    if not pool:
        return None
    # the first session each piece of news trades in; the latest one decides how far the reaction has already run
    d0 = {id(x): RO._reaction_day(x["t"], ahead=True) for x in pool}
    pool = [x for x in pool if d0[id(x)] is not None]
    if not pool:
        return None
    d_star = max(d0[id(x)] for x in pool)
    last = [x for x in pool if d0[id(x)] == d_star]
    best = max(last, key=lambda x: (abs(x["score"]), x["t"]))
    score = nw["score"] if nw["score"] is not None else 0.0
    h1 = bisect.bisect_left(S, ctx["target"]) - bisect.bisect_left(S, d_star)
    if h1 < 0 or h1 > 6:
        return None                                              # the reaction is long over
    th, b = theme(best["kind"], best["title"]), bucket(score)
    df = RO.R["hist"].get(sym)
    before = df["close"][df.index.date < d_star] if df is not None else None
    L = ctx["live"].get(sym)
    ref = float(before.iloc[-1]) if before is not None and len(before) else RO.R["base"][sym]["c1"]
    ltp = L["ltp"] if L else RO.R["base"][sym]["c1"]
    # How much of the usual reaction has already happened by now, by the clock and not by this stock's price (its own noise
    # says nothing about the news). The forecast is only the rest: a stock that has already fallen further than usual is not
    # forecast to bounce, and one with bad news is never given a target above its price.
    idx = lambda d: bisect.bisect_left(S, d)
    cur, h1 = idx(RO.live_day()) - idx(d_star), idx(ctx["target"]) - idx(d_star)
    h5 = min(h1 + 4, H)
    stage = 0.0
    if cur >= 0:
        e_cur = _estimate(m, b, th, cur)
        e_prev = _estimate(m, b, th, cur - 1) if cur >= 1 else None
        if e_cur is None:
            return None
        prev = e_prev["e"] if e_prev else 0.0
        stage = prev + (e_cur["e"] - prev) * ctx["f"] if M.market_status() == "open" else e_cur["e"]
    e1, e5 = _estimate(m, b, th, h1), _estimate(m, b, th, h5)
    if e1 is None or e5 is None:
        return None

    def card(e):
        rem = e["e"] - stage
        return {"e": round(e["e"], 2), "rem": round(rem, 2), "price": round(ltp * (1 + rem / 100), 2), "from_now": round(rem, 2), "n": e["n"], "hit": round(100 * e["hit"]),
                "lo": round(e["p25"], 2), "hi": round(e["p75"], 2), "conf": _confidence(e["n"] if e["cell"] and e["n"] >= 25 else e["n_bucket"])}
    since = (ltp / ref - 1) * 100
    out = {"sym": sym, "name": (RO.R["uni"].get(sym) or {}).get("name") or sym, "sector": (RO.R["cls"].get(sym) or {}).get("sector"),
           "ltp": round(ltp, 2), "today": round(L["pct"], 2) if L else None, "ref": round(ref, 2), "since_ref": round(since, 2), "stage": round(stage, 2),
           "overshoot": stage != 0 and (since > 0) == (stage > 0) and abs(since) >= 2 * max(abs(stage), 0.75),
           "score": round(score, 2), "impact": _impact_label(score), "theme": th, "n_items": len(items), "newest": max(x["t"] for x in items),
           "d_news": str(d_star), "target": str(ctx["target"]), "d1": card(e1), "d5": card(e5), "bucket": b, "specific": e1["cell"]}
    if full:
        groups = {}
        for x in items:
            groups.setdefault(theme(x["kind"], x["title"]), []).append(x)
        out["groups"] = [{"theme": k, "score": round(float(np.mean([y["score"] for y in v if y["score"] != 0])), 2) if any(y["score"] for y in v) else None,
                          "items": [{"t": y["t"], "title": y["title"], "score": y["score"], "why": y["why"], "src": y["src"], "kind": y["kind"], "link": y.get("link", "")}
                                    for y in sorted(v, key=lambda y: -y["t"])]} for k, v in sorted(groups.items(), key=lambda kv: -max(abs(y["score"]) for y in kv[1]))]
    return out


def stock(sym):
    ctx = _ctx()
    f = _forecast(sym, ctx, full=True)
    nw = RO.R["news"].get(sym)
    m = ctx["model"]
    return {"sym": sym, "forecast": f, "has_news": bool(nw), "check": m["check"] if m else None, "cases": m["cases"] if m else 0,
            "model_from": m["from"] if m else None, "target": str(ctx["target"]), "phase": phase(),
            "name": (RO.R["uni"].get(sym) or {}).get("name") or sym, "sector": (RO.R["cls"].get(sym) or {}).get("sector"),
            "groups": f["groups"] if f else _plain_groups(nw)}


def _plain_groups(nw):
    if not nw:
        return []
    g = {}
    for x in nw["items"]:
        g.setdefault(theme(x["kind"], x["title"]), []).append(x)
    return [{"theme": k, "score": None, "items": [{"t": y["t"], "title": y["title"], "score": y["score"], "why": y["why"], "src": y["src"], "kind": y["kind"], "link": y.get("link", "")}
                                                  for y in v]} for k, v in g.items()]


def phase():
    st, n = M.market_status(), M.now_ist()
    t = RO.target_session()
    day = t.strftime("%a %d %b")
    if st == "open":
        return {"state": "open", "text": f"Market open. The 1-day forecast is for today's close ({day}) and updates as news arrives."}
    if st == "pre-open" or (M.is_trading_day(n.date()) and n.hour * 60 + n.minute < 555):
        return {"state": "before", "text": f"Before the open. The 1-day forecast is for today's close ({day})."}
    return {"state": "closed", "text": f"Market closed. The 1-day forecast is for the next session, {day}."}


def picks(limit=15):
    """Stocks whose news points up or down, ranked by what similar news did next. Sentiment only: no price, no chart."""
    key = int(time.time() // 15)
    if _M.get("picks_key") == key and _M.get("picks"):
        return _M["picks"]
    ctx = _ctx()
    m = ctx["model"]
    if m is None:
        return {"up": [], "down": [], "ready": False, "phase": phase(), "progress": RO.R["progress"], "filings": len(RO.R["ann"])}
    rows = []
    for sym in list(RO.R["news"]):
        L = ctx["live"].get(sym)
        b = RO.R["base"].get(sym)
        if not L or not b or b["b20"] < RO.MIN_CR:
            continue
        f = _forecast(sym, ctx)
        if f and f["bucket"] != "No clear view":
            neff = f["d1"]["n"] if f["specific"] and f["d1"]["n"] >= 25 else 30
            f["rank"] = f["d1"]["rem"] * math.sqrt(neff / (neff + 30))
            f["fresh"] = time.time() - f["newest"] < 1800
            rows.append(f)
    # sentiment-only lists: the move still to come must point the way the news reads, or the stock is left out (and counted)
    good, bad = ("Positive", "Strongly positive"), ("Negative", "Strongly negative")
    up = sorted([r for r in rows if r["d1"]["rem"] >= 0.3 and r["bucket"] in good], key=lambda r: -r["rank"])[:limit]
    down = sorted([r for r in rows if r["d1"]["rem"] <= -0.3 and r["bucket"] in bad], key=lambda r: r["rank"])[:limit]
    up_all = sorted([r for r in rows if r["bucket"] in good], key=lambda r: (-r["score"], -r["newest"]))[:150]
    down_all = sorted([r for r in rows if r["bucket"] in bad], key=lambda r: (r["score"], -r["newest"]))[:150]
    skipped = sum(1 for r in rows if (r["bucket"] in good and r["d1"]["rem"] <= -0.3) or (r["bucket"] in bad and r["d1"]["rem"] >= 0.3))
    flat = sum(1 for r in rows if abs(r["d1"]["rem"]) < 0.3)
    out = {"up": up, "down": down, "up_all": up_all, "down_all": down_all, "ready": True, "phase": phase(), "check": m["check"], "cases": m["cases"], "model_from": m["from"], "considered": len(rows), "skipped": skipped, "flat": flat,
           "target": str(ctx["target"]), "filings": len(RO.R["ann"]), "newest_filing": max((x["t"] for x in RO.R["ann"][:50]), default=None),
           "updated": datetime.now().isoformat(timespec="seconds"), "market": M.market_status()}
    _M.update(picks_key=key, picks=out)
    return out


# ------------------------------------------------------------------------------- news-driven moves, set against the usual
_NF = {"dates": None, "len": 0}


def _nifty_move(day):
    """Nifty's move on a session, in %, or None when it is not in the history yet."""
    nfc = _paths()
    if not nfc:
        return None
    if _NF["len"] != len(nfc):
        _NF.update(dates=sorted(nfc), len=len(nfc))
    ds, ts = _NF["dates"], pd.Timestamp(day)
    i = bisect.bisect_left(ds, ts)
    if i < 1 or i >= len(ds) or ds[i] != ts:
        return None
    return (nfc[ds[i]] / nfc[ds[i - 1]] - 1) * 100


def annotate_events(ev):
    """Add to each news-driven move what that kind of news usually does and whether the move went with or against the reading.
    Returns how often the reading matched the direction over all of them, next to how often a stock simply went up."""
    m = model()
    scored = agree = strong = strong_agree = 0
    for e in ev:
        b, th = bucket(e["score"]), theme(e["kind"], e["headline"])
        r = _estimate(m, b, th, 0) if m else None
        nm_ = _nifty_move(e["day"])
        abn = e["pct"] - nm_ if nm_ is not None else None
        e.update(bucket=b, theme=th, typical=round(r["e"], 2) if r else None, abn=None if abn is None else round(abn, 2))
        size = abs(abn if abn is not None else e["pct"])
        e["against"] = e["score"] != 0 and (e["score"] > 0) != (e["pct"] > 0)
        e["bigger"] = r is not None and size >= max(3.0, 4 * abs(r["e"]))
        if e["score"] != 0:
            scored += 1
            ok = (e["score"] > 0) == (e["pct"] > 0)
            agree += ok
            if abs(e["score"]) >= 0.5:
                strong += 1
                strong_agree += ok
    return {"scored": scored, "agree": round(100 * agree / scored) if scored else None, "strong": strong,
            "strong_agree": round(100 * strong_agree / strong) if strong else None,
            "up_share": round(100 * sum(e["pct"] > 0 for e in ev) / len(ev)) if ev else None, "total": len(ev)}
