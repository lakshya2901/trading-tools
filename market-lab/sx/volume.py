"""Live volume surges for every listed stock, set beside the news.

Every minute the broker feed's running day volume and price are saved for each stock. A stock's volume over the last
5 / 15 / 30 / 60 minutes is then compared with what it normally trades in that stretch of the day (its 20-day average,
spread over the day with the usual shape of an Indian session). A surge with the price going up reads as buying, with the
price going down as selling. Each surge carries the news behind it, if there is any, so you can see whether it is the news
that moved the stock or something the filings do not show (a block deal, positioning in futures, a whole sector moving).

The five-minute and longer windows need the minute record to have started, so they fill in after the app has run a while
in the session. "Today" works at any time: the whole day's volume against a normal day.
"""
import bisect
import threading
import time
from datetime import datetime, timedelta

import numpy as np

from . import market as M
from . import rotation as RO

KEEP = 160                # minutes of record kept per stock
BUF = {}                  # sym -> {"t": [minute start, epoch], "v": [running day volume], "p": [price]}
LOCK = threading.Lock()
_DAY = [None]
WINDOWS = {"5": 5, "15": 15, "30": 30, "60": 60}
MIN_TURN = 1.0            # crore rupees traded inside the window: below this a ratio means nothing
MIN_RATIO = 2.0
MIN_MOVE = 0.15           # % price change over the window that makes a surge "buying" or "selling"
MIN_BASE = 2.0            # crore a day a stock must normally trade


def _cum(m):
    """Share of a normal day's trading done by minute m after the open."""
    xs, ys = zip(*RO.PROFILE)
    return float(np.interp(m, xs, ys))


def snap():
    """Save one point per stock for this minute (called every few seconds; the last call of a minute stays)."""
    from lab import prices as AN
    if AN.STATUS.get("state") != "live" or M.market_status() != "open":
        return
    hub, t, day = dict(AN.HUB), int(time.time() // 60 * 60), M.now_ist().date()
    with LOCK:
        if _DAY[0] != day:
            BUF.clear()
            _DAY[0] = day
        for s, k in hub.items():
            vol, ltp = k.get("vol"), k.get("ltp")
            if not vol or not ltp or s not in RO.R["base"]:
                continue
            b = BUF.setdefault(s, {"t": [], "v": [], "p": []})
            if b["t"] and b["t"][-1] == t:
                b["v"][-1], b["p"][-1] = vol, ltp
            else:
                b["t"].append(t)
                b["v"].append(vol)
                b["p"].append(ltp)
                if len(b["t"]) > KEEP:
                    for key in b:
                        del b[key][0]


def run(log=print):
    while True:
        try:
            snap()
        except Exception as e:
            log(f"volume record: {e}")
        time.sleep(15)


def _at(sym, win_min, now_ts):
    """(volume traded, price) at the start of the window, or None when the record does not reach back that far."""
    b = BUF.get(sym)
    if not b or not b["t"]:
        return None
    target = now_ts - win_min * 60
    i = bisect.bisect_right(b["t"], target) - 1
    if i < 0 or target - b["t"][i] > 150:
        return None
    return b["v"][i], b["p"][i]


# ------------------------------------------------------------------------------------------------------- the news side
def _prev_close_ts():
    S, ld = RO._sessions(), RO.live_day()               # the session the numbers belong to; news since the one before it
    d = next((x for x in reversed(S) if x < ld), None)
    return datetime(d.year, d.month, d.day, 15, 30, tzinfo=M.IST).timestamp() if d else time.time() - 86400


def sector_context():
    try:
        return {r["name"]: r for r in RO.compute("today", "sector")["rows"]}
    except Exception:
        return {}


def news_block(sym, dpx, sector, sctx, now, prev_close):
    """What the filings say about this stock since the last close, and whether that can be the reason."""
    nw = RO.R["news"].get(sym)
    items = [x for x in (nw["items"] if nw else []) if x["t"] >= prev_close]
    sc = sctx.get(sector) if sector else None
    sec = None
    if sc and abs(sc["x"]) >= 0.7 and (sc["x"] > 0) == (dpx > 0):
        sec = f"its sector ({RO.R['cls'].get(sym, {}).get('sector') or sector}) is moving the same way ({sc['x']:+.1f}% vs Nifty)"
    if not items:
        why = "No news found since yesterday's close"
        return {"kind": "none", "verdict": why + (", but " + sec if sec else ": likely a block or bulk deal, futures positioning or a story neither the filings nor Google News carry"), "items": [], "sector": sec}
    scored = [x for x in items if x["score"] != 0]
    lead = max(scored or items, key=lambda x: (abs(x["score"]) >= 0.2, x["t"]))
    age = (now - lead["t"]) / 60
    fresh = age <= 120
    s = lead["score"]
    label = "good" if s >= .2 else "bad" if s <= -.2 else "no clear good or bad"
    when = f"{int(age)} min ago" if age < 120 else f"{age / 60:.0f} h ago"
    if s == 0:
        v = f"Filing {when} with no clear reading, so the news may or may not explain it"
        kind = "fresh" if fresh else "since_close"
    elif (s > 0) == (dpx > 0):
        v = f"{label.capitalize()} news {when}, and the price agrees: the news is a likely reason"
        kind = "fresh" if fresh else "since_close"
    else:
        v = f"{label.capitalize()} news {when}, but the price went the other way: the market is not reading it that way, or something else is driving it"
        kind = "against"
    return {"kind": kind, "verdict": v, "lead": {"title": lead["title"], "score": lead["score"], "t": lead["t"], "src": lead["src"], "link": lead.get("link", "")},
            "items": [{"title": x["title"], "score": x["score"], "t": x["t"], "src": x["src"], "link": x.get("link", ""), "kind": x["kind"]} for x in sorted(items, key=lambda x: -x["t"])[:5]],
            "sector": sec, "age_min": int(age)}


# ----------------------------------------------------------------------------------------------------------- the lists
def _rows(win):
    """Every stock with a surge reading for this window: ratio of volume to normal, and the price change over it."""
    from lab import prices as AN
    f, (live, src) = RO.fraction(), RO._live()
    out, warm = [], 0
    now, m = time.time(), M.minute_now()
    if win == "day":
        for s, L in live.items():
            b = RO.R["base"].get(s)
            if not b or b["b20"] < MIN_BASE or f <= 0:
                continue
            out.append((s, L["turn"], L["turn"] / (b["b20"] * f), L["pct"], L["ltp"]))
        return out, 0, src
    hub = dict(AN.HUB)
    exp_frac = max(_cum(m) - _cum(m - WINDOWS[win]), 0.01)
    with LOCK:
        for s, b in RO.R["base"].items():
            k = hub.get(s)
            if not k or not k.get("vol") or not k.get("ltp") or b["b20"] < MIN_BASE:
                continue
            a = _at(s, WINDOWS[win], now)
            if a is None:
                warm += 1
                continue
            vol_w, p0 = k["vol"] - a[0], a[1]
            if vol_w <= 0 or p0 <= 0:
                continue
            turn = vol_w * k["ltp"] / 1e7
            out.append((s, turn, turn / (b["b20"] * exp_frac), (k["ltp"] / p0 - 1) * 100, k["ltp"]))
    return out, warm, src


def surges(win="15", limit=20):
    win = win if win in WINDOWS or win == "day" else "15"
    if win != "day" and M.market_status() != "open":
        win = "day"                               # windows only mean something while trading is going on
    rows, warm, src = _rows(win)
    now, pc_ts, sctx = time.time(), _prev_close_ts(), sector_context()
    live, _ = RO._live()
    res = []
    for s, turn, ratio, dpx, ltp in rows:
        if turn < MIN_TURN or ratio < MIN_RATIO or abs(dpx) < MIN_MOVE:
            continue
        c = RO.R["cls"].get(s) or {}
        L = live.get(s) or {}
        res.append({"sym": s, "name": (RO.R["uni"].get(s) or {}).get("name") or s, "sector": c.get("sector"), "ltp": round(ltp, 2), "dpx": round(dpx, 2),
                    "pct": round(L.get("pct", 0), 2), "turn": round(turn, 1), "ratio": round(ratio, 1), "side": "buy" if dpx > 0 else "sell",
                    "news": news_block(s, dpx, c.get("sector"), sctx, now, pc_ts)})
    # the other direction: big stocks whose volume has dried up (a quiet stock is not news, so only those that normally trade a lot)
    quiet = []
    for s, turn, ratio, dpx, ltp in rows:
        b = RO.R["base"].get(s)
        if b and b["b20"] >= 20 and ratio <= 0.35 and (win != "day" or RO.fraction() >= 0.15):
            c = RO.R["cls"].get(s) or {}
            quiet.append({"sym": s, "name": (RO.R["uni"].get(s) or {}).get("name") or s, "sector": c.get("sector"), "ltp": round(ltp, 2), "dpx": round(dpx, 2),
                          "pct": round((live.get(s) or {}).get("pct", 0), 2), "turn": round(turn, 1), "ratio": round(ratio, 2), "normal": round(b["b20"], 1), "side": "quiet",
                          "news": news_block(s, dpx, c.get("sector"), sctx, now, pc_ts)})
    quiet.sort(key=lambda r: r["ratio"])
    res.sort(key=lambda r: -r["ratio"])
    buy, sell = [r for r in res if r["side"] == "buy"], [r for r in res if r["side"] == "sell"]
    linked = sorted([r for r in res if r["news"]["kind"] != "none"], key=lambda r: r["news"].get("age_min", 9e9))
    depth = max((len(b["t"]) for b in BUF.values()), default=0)
    return {"win": win, "buy": buy[:limit], "sell": sell[:limit], "quiet": quiet[:limit], "linked": linked[:25], "total": len(res), "with_news": len(linked),
            "unlinked": [{"sym": r["sym"], "sector": r["sector"], "side": r["side"], "ratio": r["ratio"], "verdict": r["news"]["verdict"]} for r in res if r["news"]["kind"] == "none"][:25],
            "warming": win != "day" and warm > 0 and not rows, "depth": depth, "market": M.market_status(), "source": src,
            "updated": datetime.now().isoformat(timespec="seconds"), "need": MIN_TURN, "ratio_min": MIN_RATIO}


def find(q, limit=10):
    q = (q or "").strip().upper()
    if len(q) < 1:
        return []
    live, _ = RO._live()
    hits = [(0 if s == q else 1 if s.startswith(q) else 2, s) for s, u in RO.R["uni"].items() if s.startswith(q) or q in s or q in u["name"].upper()]
    out = []
    for _, s in sorted(hits)[:limit]:
        L = live.get(s) or {}
        out.append({"sym": s, "name": RO.R["uni"][s]["name"], "sector": (RO.R["cls"].get(s) or {}).get("sector"), "ltp": L.get("ltp"), "pct": None if "pct" not in L else round(L["pct"], 2)})
    return out


def detail(sym):
    """One stock: its volume against normal over each window, today's minute-by-minute volume, and its news."""
    b, L = RO.R["base"].get(sym), (RO._live()[0]).get(sym)
    if not b or not L:
        return {"sym": sym, "error": "No price or history for this stock yet."}
    from lab import prices as AN
    k, now, m, f = dict(AN.HUB.get(sym) or {}), time.time(), M.minute_now(), RO.fraction()
    wins = []
    for name, w in WINDOWS.items():
        a = _at(sym, w, now) if k.get("vol") else None
        if a is None:
            wins.append({"win": name, "ratio": None})
            continue
        turn = (k["vol"] - a[0]) * k["ltp"] / 1e7
        wins.append({"win": name, "turn": round(turn, 2), "ratio": round(turn / (b["b20"] * max(_cum(m) - _cum(m - w), 0.01)), 1), "dpx": round((k["ltp"] / a[1] - 1) * 100, 2)})
    series = []
    with LOCK:
        bb = BUF.get(sym)
        if bb and len(bb["t"]) > 1:
            day0 = M.now_ist().replace(hour=9, minute=15, second=0, microsecond=0).timestamp()
            for i in range(1, len(bb["t"])):
                mi = int((bb["t"][i] - day0) // 60)
                dv = max(bb["v"][i] - bb["v"][i - 1], 0)
                series.append({"m": mi, "turn": round(dv * bb["p"][i] / 1e7, 3), "exp": round(b["b20"] * (_cum(mi + 1) - _cum(mi)), 3), "p": bb["p"][i]})
    c = RO.R["cls"].get(sym) or {}
    nb = news_block(sym, L["pct"], c.get("sector"), sector_context(), now, _prev_close_ts())
    return {"sym": sym, "name": (RO.R["uni"].get(sym) or {}).get("name") or sym, "sector": c.get("sector"), "ltp": round(L["ltp"], 2), "pct": round(L["pct"], 2),
            "day": {"turn": round(L["turn"], 1), "normal": round(b["b20"], 1), "ratio": round(L["turn"] / (b["b20"] * f), 2) if b["b20"] * f > 0 else None},
            "windows": wins, "series": series, "news": nb, "market": M.market_status()}


def news_run(log=print):
    """Headlines for the stocks that are surging right now, so 'no news' means none was found and not that nobody looked."""
    time.sleep(90)
    while True:
        try:
            if RO.R["base"]:
                want = []
                for win in (("15", "day") if M.market_status() == "open" else ("day",)):
                    d = surges(win)
                    want += [r["sym"] for r in d["buy"][:20] + d["sell"][:20]]
                todo = [x for x in dict.fromkeys(want) if x not in RO.R["gnews"]][:30]
                if todo:
                    RO.refresh_google(todo)
                    RO.index_news()
        except Exception as e:
            log(f"volume news: {e}")
        time.sleep(120 if M.market_status() == "open" else 600)
