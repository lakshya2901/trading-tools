"""A three-lens scorecard for one stock: fundamental, sentiment, technical.

Each lens gets a score from 0 to 100 (50 is neutral), a verdict (Positive, Mixed, Negative, or "no reading" when there is nothing to
read) and plain reasons with the numbers behind them. Nothing here is hidden: the rules are the ones written below.

* Fundamental: the company's own numbers (growth, margins, debt, valuation, industry), from its NSE filings: lab/research.py
* Sentiment:   what the news of the last days says, and what that kind of news did to a stock before: sx/sentiment.py, sx/impact.py
* Technical:   trend, momentum, strength against Nifty, the 52-week range, today's volume, and for F&O stocks the Smart Money
               structure and the order-flow setup

The lenses answer different questions over different times: fundamentals decide whether a stock is worth owning over months and
years, sentiment is what changed in the last days, technical is whether the move is happening now. It is a reading of the evidence,
not a prediction and not advice.
"""
import time

import numpy as np

from . import rotation as RO

POS, NEG = 62, 38                      # score at or above / at or below which a lens is Positive / Negative


def verdict(score, known=True):
    if not known:
        return "No reading"
    return "Positive" if score >= POS else "Negative" if score <= NEG else "Mixed"


def clip(x, lo=-1.0, hi=1.0):
    return max(lo, min(hi, x))


# ----------------------------------------------------------------------------------------------------------- technical
def _rsi(c, n=14):
    d = np.diff(c)
    if len(d) < n + 1:
        return None
    up, dn = np.where(d > 0, d, 0.0), np.where(d < 0, -d, 0.0)
    au, ad = up[:n].mean(), dn[:n].mean()
    for i in range(n, len(d)):
        au, ad = (au * (n - 1) + up[i]) / n, (ad * (n - 1) + dn[i]) / n
    return 100.0 if ad == 0 else 100 - 100 / (1 + au / ad)


def technical(sym):
    df = RO.R["hist"].get(sym)
    if df is None or len(df) < 60:
        return {"known": False, "score": 50, "verdict": "No reading", "reasons": [{"t": "Not enough price history for this stock yet.", "s": 0}], "metrics": []}
    c = df["close"].to_numpy(float)
    v = df["volume"].to_numpy(float)
    live, _ = RO._live()
    L = live.get(sym)
    last = float(L["ltp"]) if L else float(c[-1])
    if L and RO.live_day() > df.index[-1].date():
        c = np.append(c, last)                                   # today is not in the saved history yet
    else:
        c = c.copy()
        c[-1] = last if L else c[-1]
    parts, reasons, metrics = [], [], []

    def add(weight, val, text):
        parts.append((weight, clip(val)))
        reasons.append({"t": text, "s": 1 if val > 0.25 else -1 if val < -0.25 else 0})

    sma = lambda n: float(np.mean(c[-n:])) if len(c) >= n else None
    s20, s50, s200 = sma(20), sma(50), sma(200)
    votes, said = [], []
    for name, ma in (("20-day", s20), ("50-day", s50), ("200-day", s200)):
        if ma:
            votes.append(1 if last > ma else -1)
            said.append(f"{'above' if last > ma else 'below'} its {name} average")
    if s20 and s50:
        votes.append(1 if s20 > s50 else -1)
        said.append("20-day average " + ("above" if s20 > s50 else "below") + " the 50-day")
    if votes:
        add(0.30, sum(votes) / len(votes), "Trend: " + ", ".join(said) + ".")
    metrics += [{"k": "Price", "v": f"₹{last:,.2f}"}] + [{"k": f"{n}-day average", "v": f"₹{m:,.0f}"} for n, m in ((20, s20), (50, s50), (200, s200)) if m]
    rsi = _rsi(c)
    if rsi is not None:
        r = 0.2 if rsi > 78 else clip((rsi - 50) / 20)
        add(0.20, r, f"Momentum: RSI {rsi:.0f}" + (" (stretched: a pause is common)" if rsi > 78 else " (strong)" if rsi > 60 else " (weak)" if rsi < 40 else " (neutral)") + ".")
        metrics.append({"k": "RSI (14)", "v": f"{rsi:.0f}"})
    nf = RO.R["hist"].get("^NSEI")
    if len(c) > 64 and nf is not None and len(nf) > 64:
        ret3 = (c[-1] / c[-64] - 1) * 100
        nret3 = (nf["close"].iloc[-1] / nf["close"].iloc[-64] - 1) * 100
        rs3 = ret3 - nret3
        add(0.15, rs3 / 10, f"Against Nifty: {ret3:+.1f}% in 3 months versus Nifty {nret3:+.1f}% ({'ahead by' if rs3 >= 0 else 'behind by'} {abs(rs3):.1f} points).")
        metrics.append({"k": "3-month return", "v": f"{ret3:+.1f}%"})
    if len(c) >= 120:
        hi, lo = float(c[-250:].max()), float(c[-250:].min())
        if hi > lo:
            pos = (last - lo) / (hi - lo)
            add(0.10, (pos - 0.5) * 2, f"Year range: {pos * 100:.0f}% of the way from its low to its high ({(last / hi - 1) * 100:+.1f}% from the high).")
            metrics.append({"k": "From 52-week high", "v": f"{(last / hi - 1) * 100:+.1f}%"})
    if L:
        b = RO.R["base"].get(sym)
        f = RO.fraction()
        flow = L["turn"] / (b["b20"] * f) if b and b["b20"] * f > 0 else None
        if flow is not None:
            conf = clip((flow - 1) / 2, 0, 1) * (1 if L["pct"] > 0 else -1 if L["pct"] < 0 else 0)
            add(0.10, conf, f"Today: {L['pct']:+.2f}% on {flow:.1f}x its normal volume" + (" (heavy volume backs the move)." if abs(conf) > 0.25 else " (ordinary volume)."))
            metrics.append({"k": "Volume today vs normal", "v": f"{flow:.1f}x"})
    # F&O stocks: Smart Money's structure reading and Trade Easy Flow's order-flow setup
    extra = []
    try:
        from sm import feed as F
        st = ((F.STATE.get("stocks") or {}).get(sym) or {}).get("read") or {}
        s = st.get("struct")
        if s:
            extra.append(1 if s.get("dir") == "bull" else -1)
            reasons.append({"t": f"Today's structure: {s.get('type')} {'up' if s.get('dir') == 'bull' else 'down'} at {s.get('time')} (price structure on 5-minute candles).", "s": extra[-1]})
    except Exception:
        pass
    try:
        from sm import flow as FL
        fl = (FL.snapshot().get("stocks") or {}).get(sym)
        if fl and fl.get("setup") is not None:
            side = 1 if fl.get("side") == "BULL" else -1 if fl.get("side") == "BEAR" else 0
            val = side * clip((fl["setup"] - 40) / 40, 0, 1)
            extra.append(val)
            reasons.append({"t": f"Order flow: {fl['agree']} of {fl['total']} checks agree {('bullish' if side > 0 else 'bearish' if side < 0 else '')}, setup score {fl['setup']}" + (f", {fl['bu'].lower()}" if fl.get("bu") else "") + ".", "s": 1 if val > 0.25 else -1 if val < -0.25 else 0})
            metrics.append({"k": "Order-flow setup", "v": f"{fl['setup']} ({fl['agree']}/{fl['total']})"})
    except Exception:
        pass
    if extra:
        parts.append((0.15, clip(sum(extra) / len(extra))))
    tw = sum(w for w, _ in parts)
    score = 50 + 50 * sum(w * x for w, x in parts) / tw if tw else 50
    return {"known": bool(parts), "score": round(score), "verdict": verdict(score, bool(parts)), "reasons": reasons, "metrics": metrics,
            "horizon": "Days to weeks (the order-flow and structure parts are for today)"}


# --------------------------------------------------------------------------------------------------------- sentiment
def sentiment(sym):
    nw = RO.R["news"].get(sym)
    now = time.time()
    month = [x for x in RO.R["ann"] if x["sym"] == sym and x["t"] > now - 30 * 86400 and x["score"] != 0]
    reasons, metrics = [], []
    items = []
    if nw:
        items = [{"t": x["t"], "title": x["title"], "score": x["score"], "src": x["src"], "kind": x.get("kind", ""), "link": x.get("link", "")} for x in sorted(nw["items"], key=lambda x: -x["t"])[:8]]
    if not nw and not month:
        return {"known": False, "score": 50, "verdict": "No reading", "reasons": [{"t": "No filings or headlines for this stock in the last days. A quiet stock is not a bad sign, it just has no news to read.", "s": 0}],
                "metrics": [], "items": [], "horizon": "Hours to weeks"}
    sc = nw["score"] if nw and nw.get("score") is not None else None
    if nw:
        n = nw["n"]
        if sc is None:
            reasons.append({"t": f"{n} item{'s' if n != 1 else ''} in the last 3 days, none with a clear good or bad reading.", "s": 0})
        else:
            lab = "good" if sc >= .2 else "bad" if sc <= -.2 else "mixed"
            reasons.append({"t": f"{n} item{'s' if n != 1 else ''} in the last 3 days, read together as {lab} news (score {sc:+.2f}, from -1 to +1).", "s": 1 if sc >= .2 else -1 if sc <= -.2 else 0})
            metrics.append({"k": "News score (3 days)", "v": f"{sc:+.2f}"})
    if month:
        good = sum(1 for x in month if x["score"] >= .25)
        bad = sum(1 for x in month if x["score"] <= -.25)
        reasons.append({"t": f"Last 30 days of filings: {good} good, {bad} bad, {len(month) - good - bad} mild.", "s": 1 if good > bad else -1 if bad > good else 0})
    score = 50 + 50 * (sc or 0)
    if sc is None and month:                                   # nothing new in 3 days: the month's filings tilt it a little
        good = sum(1 for x in month if x["score"] >= .25)
        bad = sum(1 for x in month if x["score"] <= -.25)
        score += 15 * (good - bad) / len(month)
    try:
        from . import impact as IM
        f = IM._forecast(sym, IM._ctx())
        if f:
            d1 = f["d1"]
            reasons.append({"t": f"Stocks with {f['bucket'].lower()} {f['theme'].lower()} news moved {d1['e']:+.1f}% on average against Nifty (up in {d1['hit']}% of {d1['n']} cases).", "s": 1 if d1["e"] > 0.3 else -1 if d1["e"] < -0.3 else 0})
            if abs(f["since_ref"]) >= 2 and sc and (f["since_ref"] > 0) != (sc > 0):
                reasons.append({"t": f"But the stock has moved {f['since_ref']:+.1f}% since the close before the news, the other way: the market is not reading it the way the word list does.", "s": -1 if sc > 0 else 1})
                score -= 12 * (1 if sc > 0 else -1)
            metrics.append({"k": "Usual move after such news", "v": f"{d1['e']:+.1f}%"})
    except Exception:
        pass
    score = max(0, min(100, score))
    known = sc is not None or bool(month)
    return {"known": known, "score": round(score), "verdict": verdict(score, known), "reasons": reasons, "metrics": metrics, "items": items, "horizon": "Hours to weeks"}


# -------------------------------------------------------------------------------------------------------- fundamental
def fundamental(sym, fast=False):
    if fast:
        return {"pending": True, "known": False, "score": 50, "verdict": "Reading…", "reasons": [], "metrics": []}
    try:
        from lab import research
        rep = research.report(sym)
    except Exception as e:
        return {"known": False, "score": 50, "verdict": "No reading", "reasons": [{"t": f"The company's filings could not be read ({type(e).__name__}).", "s": 0}], "metrics": []}
    sc, w = rep.get("scores") or {}, rep.get("weights") or {}
    use = [k for k in sc if k != "Momentum" and w.get(k)]            # momentum is the chart's business, so it is left to the technical lens
    if not use:
        return {"known": False, "score": 50, "verdict": "No reading", "reasons": [{"t": "No company numbers to read for this one.", "s": 0}], "metrics": []}
    score = 10 * sum(sc[k] * w[k] for k in use) / sum(w[k] for k in use)
    sw = rep.get("swot") or {}
    reasons = []
    for t in (sw.get("Strengths") or [])[:3]:
        reasons.append({"t": t, "s": 0 if t.startswith("No ") else 1})
    for t in (sw.get("Weaknesses") or [])[:3]:
        reasons.append({"t": t, "s": 0 if t.startswith("No ") else -1})
    for t in (sw.get("Threats") or [])[:2]:
        if not t.startswith("No "):
            reasons.append({"t": "Risk: " + t, "s": -1})
    tt, pe, spe = rep.get("ttm") or {}, rep.get("pe"), rep.get("sector_pe")
    metrics = []
    if rep.get("mcap_cr"):
        metrics.append({"k": "Market value", "v": f"₹{rep['mcap_cr']:,.0f} Cr"})
    if pe:
        metrics.append({"k": "PE (sector)", "v": f"{pe:.1f}" + (f" ({spe:.1f})" if spe else "")})
    for k, lab in (("g_inc", "Sales growth (year)"), ("g_pat", "Profit growth (year)"), ("margin", "Profit margin")):
        if tt.get(k) is not None:
            metrics.append({"k": lab, "v": f"{tt[k]:+.1f}%" if k != "margin" else f"{tt[k]:.1f}%"})
    bal = rep.get("balance") or {}
    if bal.get("de") is not None and not rep.get("financial"):
        metrics.append({"k": "Debt to equity", "v": f"{bal['de']:.2f}"})
    last = (rep.get("results") or [{}])[-1].get("label") if rep.get("results") else None
    return {"known": True, "score": round(score), "verdict": verdict(score), "reasons": reasons, "metrics": metrics, "grade": rep.get("grade"),
            "what": rep.get("what"), "as_of": last, "components": ", ".join(f"{k} {sc[k]:.0f}/10" for k in use), "horizon": "Months to years (company numbers change quarterly)"}


# ----------------------------------------------------------------------------------------------------------- together
def together(f, s, t):
    lens = [("Fundamental", f), ("Sentiment", s), ("Technical", t)]
    known = [(n, x) for n, x in lens if x.get("known")]
    pos = [n for n, x in known if x["verdict"] == "Positive"]
    neg = [n for n, x in known if x["verdict"] == "Negative"]
    if len(known) < 2:
        return {"headline": "Not enough to compare", "text": "Fewer than two of the three lenses have anything to read for this stock."}
    if len(pos) == len(known):
        return {"headline": "All lenses agree: positive", "text": "The business, the news and the chart all lean the same way. That does not make it a certainty, but nothing here argues against it."}
    if len(neg) == len(known):
        return {"headline": "All lenses agree: negative", "text": "The business, the news and the chart all lean the wrong way."}
    if pos and neg:
        a, b = pos[0], neg[0]
        hint = {("Fundamental", "Technical"): "Good business, weak chart: the numbers are fine but the price is not showing it. This usually calls for patience, not a quick trade.",
                ("Technical", "Fundamental"): "Strong chart on a weak business: a short-term move that the company's numbers do not support.",
                ("Sentiment", "Technical"): "Good news, but the price is not responding. The market may not agree yet.",
                ("Technical", "Sentiment"): "Price is strong despite bad news. Check whether the news is already in the price.",
                ("Fundamental", "Sentiment"): "Solid business with bad news around it. The news may be a passing problem or a real change.",
                ("Sentiment", "Fundamental"): "Good news on a weak business: it may lift the price briefly."}.get((a, b), "")
        return {"headline": f"The lenses disagree: {a} positive, {b} negative", "text": hint or "Positive on one lens and negative on another."}
    if pos:
        return {"headline": f"Leaning positive ({', '.join(pos)})", "text": "At least one lens is positive and none is negative; the rest are mixed."}
    if neg:
        return {"headline": f"Leaning negative ({', '.join(neg)})", "text": "At least one lens is negative and none is positive; the rest are mixed."}
    return {"headline": "No clear lean", "text": "All the lenses are mixed: nothing stands out in either direction."}


def card(sym, fast=False):
    sym = (sym or "").upper().strip()
    if sym not in RO.R["uni"]:
        return {"error": "Not a listed NSE stock (indices have no company numbers).", "sym": sym}
    c = RO.R["cls"].get(sym) or {}
    live, src = RO._live()
    L = live.get(sym) or {}
    f, s, t = fundamental(sym, fast), sentiment(sym), technical(sym)
    return {"sym": sym, "name": RO.R["uni"][sym]["name"], "sector": c.get("sector"), "industry": c.get("industry"), "ltp": round(L["ltp"], 2) if L else None,
            "pct": round(L["pct"], 2) if L else None, "fundamental": f, "sentiment": s, "technical": t, "overall": None if f.get("pending") else together(f, s, t),
            "market": RO.M.market_status(), "time": time.time()}
