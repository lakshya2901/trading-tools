"""Fetch the real option premiums for every trade of the entry-time backtest, from Groww's backtesting API.

For each trade (a stock, a day, an entry time, bull = call / bear = put) it picks the at-the-money contract of the near-month
expiry (the next expiry when the near one is under 6 days away) and downloads that contract's 5-minute candles for the day.
Everything is cached under ./cache, so a rerun only fetches what is missing. Read-only; credentials come from the environment.

Run:  GROWW_KEY=... GROWW_SECRET=... python option_fetch.py <trades.csv> <cache folder>
"""
import concurrent.futures as cf
import hashlib
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date

import pandas as pd

TRADES, CACHE = sys.argv[1], sys.argv[2]
os.makedirs(os.path.join(CACHE, "candles"), exist_ok=True)
KEY, SECRET = os.environ["GROWW_KEY"].strip(), os.environ["GROWW_SECRET"].strip()
B = "https://api.groww.in/v1"
LOCK = threading.Lock()
STATS = {"calls": 0, "retries": 0, "errors": 0}


def http(method, url, headers, body=None):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=40) as r:
        return json.loads(r.read() or b"{}")


def login():
    ts = str(int(time.time()))
    js = http("POST", f"{B}/token/api/access", {"Authorization": f"Bearer {KEY}", "Content-Type": "application/json", "Accept": "application/json", "X-API-VERSION": "1.0"},
             {"key_type": "approval", "checksum": hashlib.sha256((SECRET + ts).encode()).hexdigest(), "timestamp": ts})
    t = js.get("token")
    if not t:
        sys.exit("login refused")
    return t


TOKEN = login()


PACE = {"next": 0.0}
GAP = 0.22                                   # seconds between any two calls (about 4.5 a second), shared by every thread


def get(path, **q):
    """GET with retries: a rate limit waits and tries again; anything else is returned as an error."""
    url = f"{B}{path}?{urllib.parse.urlencode(q)}"
    for attempt in range(8):
        with LOCK:
            STATS["calls"] += 1
            wait = max(0.0, PACE["next"] - time.time())
            PACE["next"] = max(PACE["next"], time.time()) + GAP
        if wait:
            time.sleep(wait)
        try:
            return http("GET", url, {"Authorization": f"Bearer {TOKEN}", "Accept": "application/json", "X-API-VERSION": "1.0"})
        except urllib.error.HTTPError as e:
            if e.code == 429 or e.code >= 500:
                with LOCK:
                    STATS["retries"] += 1
                time.sleep(min(30, 1.5 * 2 ** attempt))
                continue
            with LOCK:
                STATS["errors"] += 1
            return {"status": "FAILURE", "http": e.code, "payload": {}}
        except Exception:
            time.sleep(2)
    return {"status": "FAILURE", "payload": {}}


def cached(name, fn):
    f = os.path.join(CACHE, name)
    if os.path.exists(f):
        return json.load(open(f))
    v = fn()
    json.dump(v, open(f, "w"))
    return v


T = pd.read_csv(TRADES)
T = T[T["mode"] == "structure"].copy()
T["day"] = pd.to_datetime(T["day"]).dt.date

# 1. expiries of every underlying
syms = sorted(T["sym"].unique())
EXP = {}


def expiries(sym):
    out = []
    for y in (2026, 2027):
        out += (get("/historical/expiries", exchange="NSE", underlying_symbol=sym, year=y).get("payload") or {}).get("expiries") or []
    return sorted(set(out))


with cf.ThreadPoolExecutor(4) as pool:
    for sym, e in zip(syms, pool.map(lambda s: cached(f"exp_{re.sub('[^A-Za-z0-9]', '_', s)}.json", lambda: expiries(s)), syms)):
        EXP[sym] = e
print("expiries:", sum(1 for v in EXP.values() if v), "of", len(syms), "underlyings have some", flush=True)


def pick_expiry(sym, d):
    for e in EXP.get(sym, []):
        ed = date.fromisoformat(e)
        if ed >= d and (ed - d).days >= 6:
            return e
    return None


# 2. contract lists for the (underlying, expiry) pairs that are needed
need = {}
for r in T.itertuples():
    e = pick_expiry(r.sym, r.day)
    if e:
        need[(r.sym, e)] = 1
CON = {}


def contracts(k):
    sym, e = k
    return (get("/historical/contracts", exchange="NSE", underlying_symbol=sym, expiry_date=e).get("payload") or {}).get("contracts") or []


keys = sorted(need)
with cf.ThreadPoolExecutor(4) as pool:
    for k, c in zip(keys, pool.map(lambda k: cached(f"con_{re.sub('[^A-Za-z0-9]', '_', k[0])}_{k[1]}.json", lambda: contracts(k)), keys)):
        CON[k] = c
print("contract lists:", len(CON), "| calls so far", STATS, flush=True)


def strike_of(c):
    m = re.search(r"-(\d+(?:\.\d+)?)-(CE|PE)$", c)
    return (float(m.group(1)), m.group(2)) if m else (None, None)


# 3. the ATM contract of every trade
chosen = []
for r in T.itertuples():
    e = pick_expiry(r.sym, r.day)
    cons = CON.get((r.sym, e)) if e else None
    if not cons:
        chosen.append(None)
        continue
    typ = "CE" if r.side == "bull" else "PE"
    best = None
    for c in cons:
        st, ty = strike_of(c)
        if ty == typ and st:
            gap = abs(st - r.price)
            if best is None or gap < best[0]:
                best = (gap, c, st)
    chosen.append(best[1] if best and best[0] / r.price < 0.04 else None)
T["contract"] = chosen
T.to_csv(os.path.join(CACHE, "trades_with_contracts.csv"), index=False)
print("trades with a contract:", T["contract"].notna().sum(), "of", len(T), flush=True)

# 4. the candles for each contract and day
pairs = sorted({(r.contract, str(r.day)) for r in T.itertuples() if isinstance(r.contract, str)})
print("candle requests needed:", len(pairs), flush=True)


def candles(p):
    c, d = p
    js = get("/historical/candles", exchange="NSE", segment="FNO", groww_symbol=c, start_time=f"{d} 09:15:00", end_time=f"{d} 15:30:00", candle_interval="5minute")
    return (js.get("payload") or {}).get("candles") or []


done = 0
t0 = time.time()
with cf.ThreadPoolExecutor(4) as pool:
    futs = {pool.submit(lambda p=p: cached(f"candles/{re.sub('[^A-Za-z0-9.-]', '_', p[0])}__{p[1]}.json", lambda: candles(p))): p for p in pairs}
    for f in cf.as_completed(futs):
        done += 1
        if done % 100 == 0:
            print(f"  {done}/{len(pairs)} candle files, {time.time() - t0:.0f}s, {STATS}", flush=True)
print("done", STATS, f"{time.time() - t0:.0f}s", flush=True)
