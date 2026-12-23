"""Sector rotation across every listed NSE stock (the ~2,450 EQ-series shares, not only F&O or the Nifty 500).

What it builds, all on your own computer:
- the stock list (NSE's EQUITY_L.csv) and NSE's own sector / industry for each stock (one polite request a stock, once)
- six months of daily price and volume per stock (Yahoo), to know what "normal" trading looks like
- live prices and volume for every stock from your broker feed (Angel One: up to 3 connections), or the Nifty 500 from NSE when no broker is connected
- the news: every NSE company announcement (one call for all companies) and Google News for the busiest movers, each scored by sx.sentiment

The quadrant: x = how much better or worse a sector is doing than Nifty (weighted by free-float market value),
y = how much money is trading in it compared with a normal day (traded value now / the 20-day average, scaled to the
time of day). Top right = strong prices with heavy money: the sectors that are leading.
"""
import bisect
import csv
import io
import json
import math
import pickle
import re
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta

import numpy as np
import pandas as pd

from . import live as LV
from . import market as M
from . import news as N
from . import sentiment as SE
from . import universe as U

ROT = M.DATA / "rot"
ROT.mkdir(exist_ok=True)
(ROT / "days").mkdir(exist_ok=True)
UNI, CLS, HIST, ANN = ROT / "universe.json", ROT / "classification.json", ROT / "hist.pkl", ROT / "announcements.json"

MIN_CR = 1.0            # a stock must normally trade at least ₹1 crore a day to count (dust would drown a sector's flow)
NEWS_DAYS = 3
RANGES = {"today": 0, "w1": 5, "m1": 21}
# share of a normal day's traded value done by this many minutes after 09:15 (a rough, U-shaped day)
PROFILE = [(0, 0.0), (15, 0.09), (30, 0.17), (60, 0.28), (120, 0.45), (180, 0.58), (240, 0.70), (300, 0.82), (345, 0.92), (375, 1.0)]

R = {"uni": {}, "cls": {}, "hist": {}, "base": {}, "ann": [], "gnews": {}, "news": {}, "snaps": [], "cache": {}, "bad_hist": {},
     "rs": {}, "stats": {}, "react": {}, "events": None, "sessions": None,
     "progress": {"universe": "", "classify": "", "history": "", "news": ""}, "news_time": None, "snap_day": None}
LOCK = threading.RLock()


# ----------------------------------------------------------------------------------------------- the stock list
def universe():
    if UNI.exists() and time.time() - UNI.stat().st_mtime < 20 * 3600:
        return json.loads(UNI.read_text())
    try:
        b = M.get("https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv").decode()
        out = {}
        for r in csv.DictReader(io.StringIO(b)):
            r = {k.strip(): (v or "").strip() for k, v in r.items()}
            if r.get("SERIES") == "EQ" and r.get("SYMBOL"):
                out[r["SYMBOL"]] = {"name": r.get("NAME OF COMPANY", r["SYMBOL"]).title(), "isin": r.get("ISIN NUMBER", "")}
        if len(out) > 1000:
            UNI.write_text(json.dumps(out))
            return out
    except Exception:
        pass
    return json.loads(UNI.read_text()) if UNI.exists() else {}


def build_classification(log=print):
    """NSE's macro / sector / industry for every stock. Resumes where it stopped; starts from the Nifty 500 already saved."""
    cls = json.loads(CLS.read_text()) if CLS.exists() else (json.loads(U.CLS.read_text()) if U.CLS.exists() else {})
    R["cls"] = cls
    now = time.time()
    todo = [s for s in R["uni"] if s not in cls or now - cls[s].get("fetched", 0) > (7 if cls[s].get("bad") else 45) * 86400]
    for i, s in enumerate(todo):
        try:
            cls[s] = U.quote(s)
        except (KeyError, IndexError, TypeError):
            cls[s] = {"bad": True, "fetched": time.time()}       # NSE has no such quote: ask again in a week
        except Exception:
            time.sleep(2)
            continue
        if i % 40 == 0:
            R["progress"]["classify"] = f"{len(cls)}/{len(R['uni'])}"
            CLS.write_text(json.dumps(cls))
        time.sleep(0.25)
    CLS.write_text(json.dumps(cls))
    R["progress"]["classify"] = f"{len(cls)}/{len(R['uni'])}"
    log(f"rotation: {sum(1 for v in cls.values() if v.get('sector'))} stocks classified")


# ------------------------------------------------------------------------------------------------- price history
def _last_session():
    d = M.now_ist().date()
    hol = M.holidays()
    if M.now_ist().hour * 60 + M.now_ist().minute < 16 * 60:
        d -= timedelta(days=1)
    while not M.is_trading_day(d, hol):
        d -= timedelta(days=1)
    return d


def build_history(log=print):
    """About six months of daily close and volume per stock. Stored as one file; each day only the missing days are fetched."""
    hist = {}
    if HIST.exists():
        try:
            hist = pickle.loads(HIST.read_bytes())
        except Exception:
            hist = {}
    if not hist:                                   # start from the year of bars the Sector Map already has
        old = sorted((M.DATA / "history").glob("*.pkl"))
        if old:
            try:
                for k, df in pd.read_pickle(old[-1]).items():
                    hist[k] = df[["close", "volume"]].dropna()
            except Exception:
                pass
    R["hist"] = hist
    derive()                                      # the Nifty 500's saved year is usable at once
    want = _last_session()
    wanted = ["^NSEI"] + list(R["uni"])
    todo = []
    for s in wanted:
        df = hist.get(s)
        if R["bad_hist"].get(s, 0) > time.time() - 3 * 86400:
            continue
        if df is None or len(df) < 60:
            todo.append((s, "1y"))
        elif df.index[-1].date() < want:
            todo.append((s, "1mo"))
    def fetch(item):
        s, rng = item
        try:
            new = U.yahoo_daily("^NSEI" if s == "^NSEI" else s + ".NS", rng)[["close", "volume"]]
            if not len(new):
                raise ValueError("empty")
            return s, new, None
        except Exception as e:
            return s, None, e

    with ThreadPoolExecutor(4) as pool:                 # Yahoo answers in about a second: four at a time is polite and 4x faster
        for i in range(0, len(todo), 40):
            slow = False
            for s, new, err in pool.map(fetch, todo[i:i + 40]):
                if err is not None:
                    R["bad_hist"][s] = time.time()
                    slow = slow or "429" in str(err)
                    continue
                old = hist.get(s)
                if old is not None and len(old):
                    new = pd.concat([old[old.index < new.index[0]], new])
                hist[s] = new.tail(300)
            R["progress"]["history"] = f"{len(hist)}/{len(wanted)}"
            if i and i % 200 == 0:
                _save_hist(hist)
                derive()
            time.sleep(30 if slow else 0.2)
    _save_hist(hist)
    R["progress"]["history"] = f"{len(hist)}/{len(wanted)}"
    derive()
    log(f"rotation: daily history for {len(hist)} stocks")


def _save_hist(hist):
    tmp = HIST.with_suffix(".tmp")
    tmp.write_bytes(pickle.dumps(dict(hist)))
    tmp.replace(HIST)


def derive():
    """What a normal day looks like for each stock, from completed sessions only."""
    today = M.now_ist().date()
    base = {}
    for s, df in list(R["hist"].items()):
        if s.startswith("^"):
            continue
        df = df[df.index.date < today]
        if len(df) < 30:
            continue
        c, v = df["close"].to_numpy(float), df["volume"].to_numpy(float)
        t = c * v / 1e7                                              # traded value, crore rupees
        n = len(t)
        base[s] = {"b20": float(np.mean(t[-20:])), "c1": float(c[-1]), "c5": float(c[-5]) if n >= 5 else None,
                   "c21": float(c[-21]) if n >= 21 else None,
                   "w_recent": float(np.mean(t[-5:])), "w_prior": float(np.mean(t[-65:-5])) if n >= 40 else None,
                   "m_recent": float(np.mean(t[-21:])), "m_prior": float(np.mean(t[-85:-21])) if n >= 60 else None}
    R["base"] = base
    R["cache"].clear()
    R["rs"].clear()                  # the sector curves, their odds and the news reactions are rebuilt from the new history
    R["stats"].clear()
    R["react"].clear()
    R["events"] = None
    R["sessions"] = None


# --------------------------------------------------------------------------------------------------------- news
# filing types: some are the exchange reacting to a move that already happened, some are paperwork, some can really move a stock
_EFFECT = re.compile(r"spurt in volume|price movement|news verification|clarification", re.I)
_NOISE = re.compile(r"esop|esos|esps|allotment of securities|monitoring agency|record date|statement of deviation|^appointment|cessation|newspaper|certificate|"
                    r"committee meeting|company secretary|options to purchase|shareholders meeting|amendment to|trading window|change in (?:director|auditor|registrar)|"
                    r"takeover regulations|change in name|schedule of|analyst|investor meet", re.I)
_MATERIAL = re.compile(r"outcome of board|bagging|award|acquisition|amalgamation|merger|buyback|buy back|dividend|press release|capacity|commencement|credit rating|"
                       r"action\(s\)|insolvency|litigation|material|tie up|agreements|monthly business|integrated filing|resignation|change in management|"
                       r"fraud|default|arrest|fund raising|preferential|qip|rights issue|demerger|scheme|joint venture|strike|fire|disruption|fundraise|restructur", re.I)


def worth_reading(kind):
    """False for filings that follow a move or are paperwork."""
    k = kind or ""
    return not (_EFFECT.search(k) or _NOISE.search(k))


def can_move_a_stock(x):
    """A filing of a material type, or any filing with a clear good or bad reading."""
    return worth_reading(x.get("kind")) and (x["score"] != 0 or bool(_MATERIAL.search(x.get("kind") or "")))


def _ann_time(s):
    try:
        return datetime.strptime(s, "%d-%b-%Y %H:%M:%S").replace(tzinfo=M.IST).timestamp()
    except (TypeError, ValueError):
        return None


def _ann_item(r):
    text = (r.get("attchmntText") or r.get("desc") or "").strip()
    t = _ann_time(r.get("an_dt"))
    if not t or not r.get("symbol"):
        return None
    if not worth_reading(r.get("desc")):
        return None
    summary = (r.get("voiceSummary") or "").strip()        # NSE's own plain-language summary, far more telling than "informed the Exchange"
    sc, why = SE.score(f"{summary} {text}".strip() or r.get("desc", ""))
    if sc == 0.0 and SE.is_routine(f"{r.get('desc', '')} {text}"):
        return None
    return {"sym": r["symbol"], "t": t, "title": (summary or text or r.get("desc") or "")[:300], "kind": r.get("desc") or "", "score": sc, "why": why,
            "src": "NSE filing", "link": r.get("attchmntFile") or "", "id": r.get("seq_id")}


def load_announcements(days=5):
    """Every company filing of the last days, in one request. Filings that only give a date or a notice are dropped."""
    a, b = (M.now_ist() - timedelta(days=days)).strftime("%d-%m-%Y"), M.now_ist().strftime("%d-%m-%Y")
    rows = M.get_json(f"https://www.nseindia.com/api/corporate-announcements?index=equities&from_date={a}&to_date={b}", 40)
    return [x for x in (_ann_item(r) for r in rows) if x]


KEEP_DAYS = 185


def refresh_announcements():
    """Keep the filings: the first time two months back (for the news-driven moves), after that only what is new."""
    cutoff = time.time() - KEEP_DAYS * 86400
    have = {x["id"]: x for x in R["ann"] if x.get("id") and x["t"] > cutoff}
    first = not have or min(x["t"] for x in have.values()) > time.time() - 150 * 86400    # not yet half a year deep
    new = 0
    spans = [(i * 6 + 6, i * 6) for i in range(31)] if first else [(1, 0)]       # (from days ago, to days ago)
    for a, b in spans:
        try:
            items = load_announcements_between(a, b)
        except Exception:
            continue
        for x in items:
            if x["id"] not in have:
                new += 1
            have[x["id"]] = x
        if first:
            time.sleep(1.0)
    R["ann"] = sorted(have.values(), key=lambda x: -x["t"])
    if new:
        R["events"] = None
        R["news_new"] = time.time()
        if first or time.time() - R.get("ann_saved", 0) > 300:           # the file is big: not rewritten for every new filing
            ANN.write_text(json.dumps(R["ann"]))
            R["ann_saved"] = time.time()


def load_announcements_between(days_from, days_to):
    a = (M.now_ist() - timedelta(days=days_from)).strftime("%d-%m-%Y")
    b = (M.now_ist() - timedelta(days=days_to)).strftime("%d-%m-%Y")
    rows = M.get_json(f"https://www.nseindia.com/api/corporate-announcements?index=equities&from_date={a}&to_date={b}", 60)
    return [x for x in (_ann_item(r) for r in rows) if x]


_FOREIGN = re.compile(r"\b(SGX|ASX|NYSE|NASDAQ|LSE|TSX|HKEX|KRX):|market cap\s*[–-]", re.I)
_CONTEXT = re.compile(r"\b(stock|share|shares|nse|bse|sensex|nifty|crore|cr|order|orders|results|profit|rs|₹|dividend|buyback|board|q[1-4])\b", re.I)


def _about(sym, name, title):
    """True when a headline is plausibly about this company: its name appears, or its ticker in capitals beside market words."""
    if _FOREIGN.search(title):
        return False
    short = re.sub(r"\b(limited|ltd\.?|corporation|corp\.?|india|industries|company|co\.?)\b", "", name or sym, flags=re.I).strip(" .,&").lower()
    if len(short) >= 4 and short in title.lower():
        return True
    return len(sym) >= 3 and re.search(rf"(?<![A-Za-z:]){re.escape(sym)}(?![A-Za-z])", title) is not None and bool(_CONTEXT.search(title))


def refresh_google(symbols):
    """Google News for these stocks (each result cached 15 minutes), keeping only headlines that are about the company."""
    for s in symbols:
        name = (R["uni"].get(s) or {}).get("name")
        try:
            items = N.stock(s, name)
        except Exception:
            continue
        R.setdefault("g_t", {})[s] = time.time()
        out = []
        for it in items:
            if not _about(s, name, it["title"]):
                continue
            try:
                t = datetime.fromisoformat(it["time"]).timestamp()
            except (KeyError, ValueError):
                continue
            if t < time.time() - NEWS_DAYS * 86400:
                continue
            sc, why = SE.score(it["title"])
            out.append({"sym": s, "t": t, "title": it["title"], "kind": it.get("tag", "NEWS"), "score": sc, "why": why, "src": it.get("source") or "News",
                        "link": it.get("link", "")})
        R["gnews"][s] = out
        time.sleep(0.6)


def stalest(k):
    """The k largest stocks whose headlines are the oldest, so the whole large-cap list is read round and round."""
    big = sorted(R["cls"], key=lambda s: -(R["cls"][s].get("ffmc") or R["cls"][s].get("mcap") or 0))[:650]
    ttl = 2700 if M.is_open() else 10800
    g = R.get("g_t", {})
    due = [s for s in big if time.time() - g.get(s, 0) > ttl and s in R["base"]]
    return sorted(due, key=lambda s: g.get(s, 0))[:k]


def index_news():
    """Per stock: the recency-weighted score of its news of the last days, how many items, and the items."""
    per = {}
    for x in R["ann"]:
        if worth_reading(x.get("kind")):
            per.setdefault(x["sym"], []).append(x)
    for s, xs in R["gnews"].items():
        per.setdefault(s, []).extend(xs)
    now, out = time.time(), {}
    for s, xs in per.items():
        xs = [x for x in xs if x["t"] > now - NEWS_DAYS * 86400]
        if not xs:
            continue
        xs.sort(key=lambda x: -x["t"])
        # a filing with no opinion words counts as news but does not pull the score towards zero
        sx = [x for x in xs if x["score"] != 0]
        w = [math.exp(-(now - x["t"]) / 3600 / 36) for x in sx]
        sc = sum(wi * x["score"] for wi, x in zip(w, sx)) / sum(w) if sx else None
        out[s] = {"score": None if sc is None else round(sc, 2), "n": len(xs), "items": sorted(xs, key=lambda x: (x["score"] == 0, -x["t"]))[:40]}
    R["news"] = out
    R["news_time"] = now


# ------------------------------------------------------------------------------------------------ live numbers
def fraction():
    """How much of a normal day's trading is usually done by now (1 once the day is over)."""
    if M.market_status() != "open":
        return 1.0
    m = max(0, M.minute_now())
    for (m0, f0), (m1, f1) in zip(PROFILE, PROFILE[1:]):
        if m <= m1:
            return max(0.04, f0 + (f1 - f0) * (m - m0) / (m1 - m0))
    return 1.0


SPLIT_GUARD = 0.35       # no listed stock really moves 35% in a session: beyond that the previous close is unadjusted


def true_prev(sym, ltp, prev):
    """The previous close to measure today's move from. On a split or bonus day the broker's and NSE's previous close are
    still the old, unadjusted price, so the stock looks like it crashed (BOSCHLTD -94% on a 1:10 split) and drags its whole
    sector with it. The daily history is adjusted, so its last close is used instead; None when that is implausible too."""
    if not (ltp and prev):
        return prev
    if abs(ltp / prev - 1) <= SPLIT_GUARD:
        return prev
    b = R["base"].get(sym)
    alt = b and b.get("c1")
    return alt if alt and abs(ltp / alt - 1) <= SPLIT_GUARD else None


def _live():
    """sym -> {ltp, prev, pct, turn (crore)}: the broker's ticks where it has them, NSE's Nifty 500 list otherwise."""
    out, src = {}, "none"
    try:
        from lab import prices as AN
        if AN.STATUS.get("state") == "live":
            hub = dict(AN.HUB)
            for s, k in hub.items():
                ltp, prev, vol = k.get("ltp"), k.get("prev"), k.get("vol")
                if not (ltp and prev) or s not in R["base"]:
                    continue
                prev = true_prev(s, ltp, prev)
                if not prev:
                    continue
                h, l = k.get("high"), k.get("low")
                px = (h + l + ltp) / 3 if h and l else ltp
                out[s] = {"ltp": ltp, "prev": prev, "pct": (ltp / prev - 1) * 100, "turn": (vol or 0) * px / 1e7, "live": True}
            if out:
                src = "broker"
    except Exception:
        pass
    for s, k in (LV.S.get("stocks") or {}).items():                     # NSE's Nifty 500 list fills any gap
        if s in out or s not in R["base"] or not k.get("ltp") or not k.get("prev"):
            continue
        pv = true_prev(s, k["ltp"], k["prev"])
        if not pv:
            continue
        out[s] = {"ltp": k["ltp"], "prev": pv, "pct": (k["ltp"] / pv - 1) * 100, "turn": k.get("value_cr") or 0, "live": False}
        src = src if src != "none" else "nse"
    if not out:                                                          # nothing live: the last finished session
        for s, b in R["base"].items():
            df = R["hist"].get(s)
            if df is not None and len(df) > 2:
                c, v = df["close"].to_numpy(float), df["volume"].to_numpy(float)
                out[s] = {"ltp": c[-1], "prev": c[-2], "pct": (c[-1] / c[-2] - 1) * 100, "turn": c[-1] * v[-1] / 1e7, "live": False}
        src = "history"
    return out, src


def _nifty(rng):
    k = None
    try:
        from lab import prices as AN
        k = AN.HUB.get("NIFTY") if AN.STATUS.get("state") == "live" else None
    except Exception:
        pass
    ltp = (k or {}).get("ltp") or (LV.S["indices"].get("NIFTY 50") or {}).get("last")
    prev = (k or {}).get("prev") or (LV.S["indices"].get("NIFTY 50") or {}).get("prev")
    if rng == "today":
        if ltp and prev:
            return (ltp / prev - 1) * 100
        df = R["hist"].get("^NSEI")
        return float((df["close"].iloc[-1] / df["close"].iloc[-2] - 1) * 100) if df is not None and len(df) > 2 else 0.0
    df = R["hist"].get("^NSEI")
    if df is None or len(df) < 25:
        return 0.0
    c = df[df.index.date < M.now_ist().date()]["close"].to_numpy(float)
    ref = c[-RANGES[rng]]
    return float(((ltp or c[-1]) / ref - 1) * 100)


def quadrant(x, y):
    return ("Leading" if y >= 1 else "Fading") if x >= 0 else ("Under pressure" if y >= 1 else "Lagging")


def compute(rng="today", by="sector"):
    """The bubbles: one per sector (or industry), built from every stock that has data."""
    key = (rng, by, int(time.time() // 5))
    with LOCK:
        hit = R["cache"].get(key)
    if hit:
        return hit
    f, (live, src) = fraction(), _live()
    nifty = _nifty(rng)
    n_days = RANGES.get(rng, 0)
    groups = {}
    for s, c in list(R["cls"].items()):
        g = c.get(by)
        b, L = R["base"].get(s), live.get(s)
        if not g or not b or not L or b["b20"] < MIN_CR:
            continue
        w = c.get("ffmc") or c.get("mcap") or b["b20"] * 1e7
        if n_days == 0:
            ret = L["pct"]
            recent, prior = L["turn"], b["b20"] * f
        else:
            ref = b["c5"] if n_days == 5 else b["c21"]
            pr = b["w_prior"] if n_days == 5 else b["m_prior"]
            rc = b["w_recent"] if n_days == 5 else b["m_recent"]
            if not ref or not pr:
                continue
            ret, recent, prior = (L["ltp"] / ref - 1) * 100, rc, pr
        d = groups.setdefault(g, {"w": 0.0, "wr": 0.0, "recent": 0.0, "prior": 0.0, "turn": 0.0, "up": 0, "down": 0, "up_turn": 0.0, "n": 0,
                                  "stocks": [], "nl": 0})
        d["w"] += w
        d["wr"] += w * ret
        d["recent"] += recent
        d["prior"] += prior
        d["turn"] += L["turn"]
        d["n"] += 1
        d["nl"] += 1 if L["live"] else 0
        if L["pct"] > 0:
            d["up"] += 1
            d["up_turn"] += L["turn"]
        elif L["pct"] < 0:
            d["down"] += 1
        d["stocks"].append(s)
    news = R["news"]
    rows = []
    for g, d in groups.items():
        if d["n"] < 3 or d["w"] <= 0 or d["prior"] <= 0:
            continue
        x = d["wr"] / d["w"] - nifty
        y = d["recent"] / d["prior"]
        ns = [(s, news[s]) for s in d["stocks"] if s in news and news[s]["score"] is not None]
        tw = sum(max(live[s]["turn"], 0.01) for s, _ in ns)
        sc = sum(max(live[s]["turn"], 0.01) * nw["score"] for s, nw in ns) / tw if tw else None
        npos, nneg = sum(1 for _, nw in ns if nw["score"] >= 0.25), sum(1 for _, nw in ns if nw["score"] <= -0.25)
        rows.append({"name": g, "x": round(x, 2), "y": round(y, 2), "size": round(d["turn"], 1), "n": d["n"], "up": d["up"], "down": d["down"],
                     "up_share": round(d["up_turn"] / d["turn"], 2) if d["turn"] else None, "quad": quadrant(x, y),
                     "news": None if sc is None else round(sc, 2), "news_stocks": len(ns), "news_pos": npos, "news_neg": nneg})
    rows.sort(key=lambda r: -r["size"])
    snap = _trail_point(rng, by)
    for r in rows:
        r["trail"] = snap.get(r["name"]) if snap else None
    out = {"range": rng, "by": by, "nifty": round(nifty, 2), "rows": rows, "fraction": round(f, 2), "source": src,
           "stocks_priced": len(live), "stocks_total": len(R["uni"]), "time": datetime.now().isoformat(timespec="seconds"),
           "progress": R["progress"], "classified": sum(1 for v in R["cls"].values() if v.get("sector")), "history": len(R["hist"]),
           "news_items": len(R["ann"]), "news_stocks": len(news), "market": M.market_status()}
    with LOCK:
        R["cache"][key] = out
    return out


def group_view(name, rng="today", by="sector", limit=80):
    """Inside one sector: every stock, with its move, its money and its news."""
    f, (live, src) = fraction(), _live()
    rows = []
    for s, c in list(R["cls"].items()):
        if c.get(by) != name:
            continue
        b, L = R["base"].get(s), live.get(s)
        if not b or not L:
            continue
        nw = R["news"].get(s)
        n_days = RANGES.get(rng, 0)
        ref = None if n_days == 0 else (b["c5"] if n_days == 5 else b["c21"])
        ret = L["pct"] if n_days == 0 else ((L["ltp"] / ref - 1) * 100 if ref else None)
        top = (nw or {}).get("items") or []
        rows.append({"sym": s, "name": (R["uni"].get(s) or {}).get("name") or s, "industry": c.get("industry"), "ltp": round(L["ltp"], 2),
                     "pct": round(L["pct"], 2), "ret": None if ret is None else round(ret, 2), "turn": round(L["turn"], 1),
                     "flow": round(L["turn"] / (b["b20"] * f), 2) if b["b20"] * f > 0 else None, "base": round(b["b20"], 1),
                     "mcap_cr": round((c.get("mcap") or 0) / 1e7), "news": nw["score"] if nw else None, "news_n": nw["n"] if nw else 0,
                     "headline": top[0]["title"] if top else None, "headline_t": top[0]["t"] if top else None, "src": top[0]["src"] if top else None,
                     "link": top[0].get("link") if top else None})
    rows.sort(key=lambda r: -r["turn"])
    heads = sorted([x for s in (r["sym"] for r in rows) for x in (R["news"].get(s) or {}).get("items", [])], key=lambda x: -abs(x["score"]) - x["t"] / 1e12)[:12]
    return {"name": name, "by": by, "range": rng, "count": len(rows), "stocks": rows[:limit], "headlines": heads, "source": src}


# ------------------------------------------------------------------------------------------- the 30-minute tails
def _trail_point(rng, by):
    if rng != "today" or by != "sector":
        return None
    m = M.minute_now()
    old = [s for s in R["snaps"] if s["m"] <= m - 30]
    return old[-1]["pts"] if old else None


def record():
    m = M.minute_now()
    if M.market_status() != "open" or not (0 <= m <= 375):
        return
    day = M.now_ist().date()
    if R["snap_day"] != day:
        p = ROT / "days" / f"{day}.json"
        R["snaps"] = json.loads(p.read_text()) if p.exists() else []
        R["snap_day"] = day
    if R["snaps"] and R["snaps"][-1]["m"] > m - 5:
        return
    out = compute("today", "sector")
    R["snaps"].append({"m": m, "pts": {r["name"]: [r["x"], r["y"]] for r in out["rows"]}})
    (ROT / "days" / f"{day}.json").write_text(json.dumps(R["snaps"]))


# -------------------------------------------------------------------------------------------------- the workers
def top_movers(k=40):
    live, _ = _live()
    f = fraction()
    sc = []
    for s, L in live.items():
        b = R["base"].get(s)
        if b and b["b20"] >= MIN_CR:
            sc.append((abs(L["pct"]) * math.log1p(L["turn"]) + (L["turn"] / max(b["b20"] * f, 0.01)), s))
    return [s for _, s in sorted(sc, reverse=True)[:k]]


def news_loop(log=print):
    if ANN.exists():
        try:
            R["ann"] = json.loads(ANN.read_text())
        except Exception:
            R["ann"] = []
        for x in R["ann"]:                       # read again with the current word list, so a fix to it reaches the saved filings too
            x["score"], x["why"] = SE.score(x["title"])
        R["events"] = None
    last_g = 0
    while True:
        try:
            refresh_announcements()
            index_news()                          # the filings count at once; Google News joins when it has been fetched
            if time.time() - last_g > (900 if M.is_open() else 3600) and R["base"]:
                refresh_google(top_movers(40))
                last_g = time.time()
            if R["base"]:
                refresh_google(stalest(30 if M.is_open() else 60))          # keeps every large stock's headlines in view, a few at a time
            index_news()
            R["progress"]["news"] = f"{len(R['ann'])} filings, {len(R['news'])} stocks with news"
        except Exception as e:
            log(f"rotation news: {e}")
        time.sleep(45 if M.is_open() else 300)


def snap_loop(log=print):
    while True:
        try:
            if R["base"]:
                record()
        except Exception as e:
            log(f"rotation snapshot: {e}")
        time.sleep(30)


def run(log=print):
    """Build the lists once (slowly, in the background), then keep them fresh."""
    threading.Thread(target=news_loop, args=(log,), daemon=True).start()
    threading.Thread(target=snap_loop, args=(log,), daemon=True).start()
    day = None
    while True:
        try:
            if day != M.now_ist().date():
                R["uni"] = universe()
                R["progress"]["universe"] = f"{len(R['uni'])} stocks"
                log(f"rotation: {len(R['uni'])} listed stocks")
                # NSE (sectors) and Yahoo (prices) are different sites, so the two lists are built side by side
                t = threading.Thread(target=build_classification, args=(log,), daemon=True)
                t.start()
                build_history(log)
                t.join()
                day = M.now_ist().date()
        except Exception as e:
            log(f"rotation: {e}")
        time.sleep(1800)


def symbols():
    """Every stock the live feed should carry."""
    return list(R["uni"])


# =========================================================================================== trend life-cycle (4 quadrants)
# Each sector's price is turned into a line "sector / Nifty". x = that line against its own recent average, y = how fast x is
# changing. Both are 100 when level. Clockwise a sector travels  Lagging -> Improving -> Leading -> Weakening -> Lagging.
TF = {"short": (10, 3, 2), "medium": (20, 5, 3), "long": (50, 10, 5)}   # (average length, momentum length, smoothing), in sessions
TAIL = 10
HORIZON = 10                                                       # sessions looked ahead when counting what happened next
QUADS = ("Leading", "Improving", "Lagging", "Weakening")
MEANING = {"Leading": "Trending now", "Improving": "Could start trending soon", "Lagging": "Not trending, and not soon",
           "Weakening": "Was trending, now fading"}


def quad4(x, y):
    return ("Leading" if y >= 100 else "Weakening") if x >= 100 else ("Improving" if y >= 100 else "Lagging")


def live_day():
    """The session the live prices belong to: today once it has started, otherwise the last one that finished."""
    n = M.now_ist()
    d, hol = n.date(), M.holidays()
    if M.is_trading_day(d, hol) and n.hour * 60 + n.minute >= 555:
        return d
    d -= timedelta(days=1)
    while not M.is_trading_day(d, hol):
        d -= timedelta(days=1)
    return d


def _rs_lines(by):
    """Per group: the daily return of its stocks (weighted by free-float value) and the line sector / Nifty, from completed sessions."""
    with LOCK:
        if by in R["rs"]:
            return R["rs"][by]
    today = M.now_ist().date()
    nf = R["hist"].get("^NSEI")
    if nf is None or len(nf) < 80:
        return None
    cols, groups = {}, {}
    for s, c in list(R["cls"].items()):
        g, b, df = c.get(by), R["base"].get(s), R["hist"].get(s)
        if not g or not b or df is None or b["b20"] < MIN_CR:
            continue
        cols[s] = df["close"][df.index.date < today]
        groups.setdefault(g, []).append(s)
    if not cols:
        return None
    P = pd.DataFrame(cols).sort_index().tail(260)
    rets = P.pct_change(fill_method=None).clip(-0.25, 0.25)       # a split that Yahoo did not adjust must not move a sector
    nclose = nf["close"][nf.index.date < today].reindex(P.index).ffill()
    nret = nclose.pct_change().fillna(0.0).to_numpy()
    nidx = np.cumprod(1 + nret)
    lines, daily = {}, {}
    for g, syms in groups.items():
        if len(syms) < 3:
            continue
        w = np.array([(R["cls"][s].get("ffmc") or R["cls"][s].get("mcap") or R["base"][s]["b20"] * 1e7) for s in syms], float)
        X = rets[syms].to_numpy()
        ok = ~np.isnan(X)
        den, cnt = (ok * w).sum(axis=1), ok.sum(axis=1)
        r = np.where((cnt >= 3) & (den > 0), np.nansum(X * w, axis=1) / np.where(den > 0, den, 1), np.nan)
        if np.isnan(r).mean() > .5:
            continue
        idx = np.cumprod(1 + np.nan_to_num(r))
        lines[g], daily[g] = idx / nidx, r
    out = {"dates": list(P.index.date), "rs": lines, "r": daily, "members": groups}
    with LOCK:
        R["rs"][by] = out
    return out


def _curve(rs, ma, roc, sm=1):
    s = pd.Series(rs, dtype=float)
    s = s.rolling(sm, min_periods=1).mean() if sm > 1 else s        # a little smoothing, or a sector would change quadrant every day
    x = 100 * s / s.rolling(ma, min_periods=ma).mean()
    y = 100 + (x - x.shift(roc))
    return x.to_numpy(), y.to_numpy()


def _stats(by, tf):
    """What followed, in this data, each time any group stood in a quadrant: where it was 10 sessions later and how much it out- or underperformed."""
    key = (by, tf)
    with LOCK:
        if key in R["stats"]:
            return R["stats"][key]
    L = _rs_lines(by)
    if not L:
        return {}
    ma, roc, sm = TF[tf]
    acc = {q: {"n": 0, "to": dict.fromkeys(QUADS, 0), "reach": 0, "rel": []} for q in QUADS}
    for g, rs in L["rs"].items():
        x, y = _curve(rs, ma, roc, sm)
        ok = ~(np.isnan(x) | np.isnan(y))
        q = np.array([quad4(a, b) if o else "" for a, b, o in zip(x, y, ok)])
        for i in range(len(q) - HORIZON):
            if not q[i] or not q[i + HORIZON] or np.isnan(rs[i]) or np.isnan(rs[i + HORIZON]):
                continue
            a = acc[q[i]]
            a["n"] += 1
            a["to"][q[i + HORIZON]] += 1
            a["reach"] += "Leading" in set(q[i + 1:i + HORIZON + 1])
            a["rel"].append(rs[i + HORIZON] / rs[i] - 1)
    out = {}
    for k, a in acc.items():
        n = a["n"]
        out[k] = {"n": n, "to": {t: round(100 * c / n) for t, c in a["to"].items()} if n else {}, "reach_leading": round(100 * a["reach"] / n) if n and k != "Leading" else None,
                  "avg_rel": round(100 * float(np.mean(a["rel"])), 2) if n else None,
                  "hit_rel": round(100 * float(np.mean(np.array(a["rel"]) > 0))) if n else None}
    with LOCK:
        R["stats"][key] = out
    return out


def _journey(quads, last=40):
    """The last sessions as runs: [["Lagging", 9], ["Improving", 4], ["Leading", 3]]."""
    out = []
    for q in [x for x in quads[-last:] if x]:
        if out and out[-1][0] == q:
            out[-1][1] += 1
        else:
            out.append([q, 1])
    return out


def outlook(q, tail, st):
    """A plain sentence: where the sector is, which way it is moving, and how often that situation went on in the past."""
    if len(tail) < 4:
        return ""
    dx, dy = tail[-1][0] - tail[-4][0], tail[-1][1] - tail[-4][1]
    odds = (st or {}).get(q) or {}
    n, to = odds.get("n") or 0, odds.get("to") or {}
    top = sorted(((v, k) for k, v in to.items() if k != q), reverse=True)[:1]
    hist = f" In {n} past cases like this, {to.get(q, 0)}% stayed here and {top[0][0]}% moved to {top[0][1]} within {HORIZON} sessions." if n >= 30 and top else ""
    if q == "Leading":
        s = "Still trending, and momentum is rising." if dy > 0 else "Still trending, but momentum is slowing: the first sign it may start fading."
    elif q == "Improving":
        s = "Weak so far but turning up fast; it is heading towards Leading." if dx > 0 else "Momentum is up but the strength has not followed yet."
    elif q == "Weakening":
        s = "Momentum is picking up again; it may turn back to Leading." if dy > 0 else "Was trending; strength and momentum are both fading."
    else:
        s = "Starting to bottom out; it may move to Improving next." if dy > 0 and dx > 0 else "Weak and still falling or flat; no sign of a turn yet."
    return s + hist


def rrg(tf="medium", by="sector"):
    """The four-quadrant view: each group's position, its path of the last sessions, its history and what followed in the past."""
    L = _rs_lines(by)
    if not L:
        return {"rows": [], "progress": R["progress"], "tf": tf, "by": by, "ready": False}
    ma, roc, sm = TF[tf]
    st = _stats(by, tf)
    flow = {r["name"]: r for r in compute("today", by)["rows"]}
    ld = live_day()
    last = L["dates"][-1]
    rows = []
    for g, rs in L["rs"].items():
        f = flow.get(g)
        series = list(rs)
        if ld > last and f is not None:                       # today's move (or the last finished session's, if history is a day behind)
            base = next((v for v in reversed(series) if not np.isnan(v)), None)
            if base is not None:
                series.append(base * (1 + f["x"] / 100))
        x, y = _curve(series, ma, roc, sm)
        ok = ~(np.isnan(x) | np.isnan(y))
        if ok.sum() < TAIL:
            continue
        quads = [quad4(a, b) if o else "" for a, b, o in zip(x, y, ok)]
        tail = [[round(float(a), 3), round(float(b), 3)] for a, b, o in zip(x[-TAIL:], y[-TAIL:], ok[-TAIL:]) if o]
        q = quads[-1]
        sp = [v for v in series[-60:] if not np.isnan(v)]
        rows.append({"name": g, "x": tail[-1][0], "y": tail[-1][1], "quad": q, "meaning": MEANING[q], "tail": tail, "journey": _journey(quads),
                     "spark": [round(100 * v / sp[0], 2) for v in sp], "odds": st.get(q), "outlook": outlook(q, tail, st),
                     "size": (f or {}).get("size") or 0, "n": (f or {}).get("n") or len(L["members"].get(g, [])), "today": (f or {}).get("x"),
                     "up": (f or {}).get("up"), "down": (f or {}).get("down"), "news": (f or {}).get("news"), "news_stocks": (f or {}).get("news_stocks", 0),
                     "news_pos": (f or {}).get("news_pos", 0), "news_neg": (f or {}).get("news_neg", 0), "money": (f or {}).get("y")})
    rows.sort(key=lambda r: -(r["size"] or 0))
    counts = {k: sum(1 for r in rows if r["quad"] == k) for k in QUADS}
    return {"rows": rows, "tf": tf, "by": by, "ready": True, "counts": counts, "stats": st, "meaning": MEANING, "horizon": HORIZON,
            "sessions": len(L["dates"]), "from": str(L["dates"][0]), "to": str(ld if ld > last else last), "progress": R["progress"],
            "classified": sum(1 for v in R["cls"].values() if v.get("sector")), "history": len(R["hist"]), "news_items": len(R["ann"]),
            "market": M.market_status(), "source": compute("today", by)["source"], "stocks_priced": compute("today", by)["stocks_priced"],
            "stocks_total": len(R["uni"])}


# ========================================================================================= news that moved a stock
def _sessions():
    if R["sessions"] is None:
        nf = R["hist"].get("^NSEI")
        S = sorted(set(nf.index.date)) if nf is not None else []
        ld = live_day()
        if S and ld > S[-1]:
            S.append(ld)
        R["sessions"] = S
    return R["sessions"]


def _reaction_day(t, ahead=False):
    """The session a piece of news first trades in: that day if it came before 15:30 on a trading day, otherwise the next session.
    With ahead=True news that came after today's close gets tomorrow's date (otherwise it has no session yet)."""
    S = sessions_ahead() if ahead else _sessions()
    n = datetime.fromtimestamp(t, M.IST)
    d, m = n.date(), n.hour * 60 + n.minute
    i = bisect.bisect_left(S, d)
    if i < len(S) and S[i] == d and m < 930:
        return d
    j = bisect.bisect_right(S, d)
    return S[j] if j < len(S) else None


def _reaction(sym, day, live, f):
    """(move of that session in %, its traded volume as a multiple of the stock's normal, move since the close of that session, in %)."""
    b, df = R["base"].get(sym), R["hist"].get(sym)
    if b is None or df is None:
        return None
    L = live.get(sym)
    now_px = L["ltp"] if L else b["c1"]
    ld = live_day()
    if day == ld and L:                                           # the session is still on (or just ended): the live numbers
        return {"pct": round(L["pct"], 2), "vol": round(L["turn"] / (b["b20"] * (f if day == M.now_ist().date() else 1)), 2) if b["b20"] > 0 else None, "since": 0.0}
    if day > ld:
        return None
    key = (sym, day)
    if key in R["react"]:
        r = R["react"][key]
    else:
        ts = pd.Timestamp(day)
        if ts not in df.index:
            return None
        i = df.index.get_loc(ts)
        if i < 21:
            return None
        c, v = df["close"].to_numpy(float), df["volume"].to_numpy(float)
        base_v = float(np.mean(v[i - 20:i]))
        r = R["react"][key] = (round((c[i] / c[i - 1] - 1) * 100, 2), round(v[i] / base_v, 2) if base_v > 0 else None, float(c[i]))
    return {"pct": r[0], "vol": r[1], "since": round((now_px / r[2] - 1) * 100, 2)}


def events(days=60, min_move=4.0, min_vol=1.5):
    """Days when a stock moved hard on the first session after its news: the PI Industries / PolicyBazaar kind of break."""
    if not R["base"]:
        return []
    key = (days, min_move, min_vol, int(time.time() // 120))
    cache = R["events"] if isinstance(R["events"], dict) else {}
    if key in cache:
        return cache[key]
    f, (live, _) = fraction(), _live()
    cutoff = time.time() - days * 86400
    best = {}
    for x in R["ann"]:
        if x["t"] < cutoff or x["sym"] not in R["base"] or R["base"][x["sym"]]["b20"] < MIN_CR or not can_move_a_stock(x):
            continue
        day = _reaction_day(x["t"])
        if day is None:
            continue
        k = (x["sym"], day)
        rank = (x["score"] != 0, abs(x["score"]), x["t"])
        if k not in best or rank > best[k][0]:
            best[k] = (rank, x)
    out = []
    for (sym, day), (_, x) in best.items():
        r = _reaction(sym, day, live, f)
        if not r or abs(r["pct"]) < min_move or (r["vol"] is not None and r["vol"] < min_vol):
            continue
        c = R["cls"].get(sym) or {}
        out.append({"sym": sym, "name": (R["uni"].get(sym) or {}).get("name") or sym, "sector": c.get("sector"), "industry": c.get("industry"),
                    "day": str(day), "pct": r["pct"], "vol": r["vol"], "since": r["since"], "news_t": x["t"], "headline": x["title"], "kind": x["kind"],
                    "score": x["score"], "why": x["why"], "src": x["src"], "link": x.get("link", "")})
    out.sort(key=lambda e: (e["day"], abs(e["pct"])), reverse=True)
    R["events"] = {k: v for k, v in cache.items() if k[3] == key[3]} | {key: out}       # keep only this two-minute round
    return out


def movers(kind="gainers", rng="today", sector=None, by="sector", limit=60):
    """The biggest risers or fallers across every stock, each with the news that came with it."""
    f, (live, src) = fraction(), _live()
    n_days = RANGES.get(rng, 0)
    ev = {(e["sym"], e["day"]): e for e in events(5, 3.0, 1.2)}
    rows = []
    for s, c in list(R["cls"].items()):
        b, L = R["base"].get(s), live.get(s)
        if not b or not L or b["b20"] < MIN_CR or (sector and c.get(by) != sector):
            continue
        ref = None if n_days == 0 else (b["c5"] if n_days == 5 else b["c21"])
        ret = L["pct"] if n_days == 0 else ((L["ltp"] / ref - 1) * 100 if ref else None)
        if ret is None:
            continue
        nw = R["news"].get(s)
        it = None
        if nw and nw["items"]:
            it = max(nw["items"], key=lambda x: (x["score"] != 0, x["t"]))
        rows.append({"sym": s, "name": (R["uni"].get(s) or {}).get("name") or s, "sector": c.get("sector"), "industry": c.get("industry"), "ltp": round(L["ltp"], 2),
                     "ret": round(ret, 2), "pct": round(L["pct"], 2), "turn": round(L["turn"], 1),
                     "flow": round(L["turn"] / (b["b20"] * f), 2) if b["b20"] * f > 0 else None, "news": nw["score"] if nw else None,
                     "headline": it["title"] if it else None, "headline_t": it["t"] if it else None, "src": it["src"] if it else None,
                     "link": it.get("link") if it else None, "why": it["why"] if it else [],
                     "driven": bool(it) and abs(L["pct"]) >= 3 and time.time() - it["t"] < 3 * 86400})
    rows.sort(key=lambda r: -r["ret"] if kind == "gainers" else r["ret"])
    return {"kind": kind, "range": rng, "sector": sector, "count": len(rows), "rows": rows[:limit], "source": src}


def sessions_ahead(n=15):
    """The known sessions plus the next n trading days, so 'next session' has a date even on a weekend."""
    S = list(_sessions())
    d, hol = (S[-1] if S else M.now_ist().date()), M.holidays()
    for _ in range(n * 2):
        d += timedelta(days=1)
        if M.is_trading_day(d, hol):
            S.append(d)
            if len(S) >= len(_sessions()) + n:
                break
    return S


def target_session():
    """The session the '1 day' forecast is for: today's close while today's session is not over, otherwise the next session."""
    n = M.now_ist()
    d, hol = n.date(), M.holidays()
    if M.is_trading_day(d, hol) and n.hour * 60 + n.minute < 930:
        return d
    d += timedelta(days=1)
    while not M.is_trading_day(d, hol):
        d += timedelta(days=1)
    return d
