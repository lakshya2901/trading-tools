"""1-minute index candles from Angel One, using the session Trade Easy Flow already holds (read-only; nothing is printed or stored
except the candles). Run: python fetch_angel.py <out folder> <days back>"""
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta

import pandas as pd

OUT, DAYS = sys.argv[1], int(sys.argv[2])
os.makedirs(OUT, exist_ok=True)
TR = "/Users/lbabel/trading/tredye-noti"
sess = json.load(open(f"{TR}/data/angel-session.json"))
env = dict(l.strip().split("=", 1) for l in open(f"{TR}/.env") if "=" in l and not l.startswith("#"))
H = {"Content-Type": "application/json", "Accept": "application/json", "X-UserType": "USER", "X-SourceID": "WEB", "X-ClientLocalIP": "127.0.0.1",
     "X-ClientPublicIP": "127.0.0.1", "X-MACAddress": "00:00:00:00:00:00", "X-PrivateKey": env["ANGEL_API_KEY"], "Authorization": "Bearer " + sess["jwt"]}
URL = "https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData"
INDICES = {"NIFTY": "99926000", "BANKNIFTY": "99926009"}


def candles(token, a, b):
    body = json.dumps({"exchange": "NSE", "symboltoken": token, "interval": "ONE_MINUTE", "fromdate": a, "todate": b}).encode()
    for attempt in range(6):
        try:
            with urllib.request.urlopen(urllib.request.Request(URL, data=body, headers=H, method="POST"), timeout=40) as r:
                js = json.loads(r.read())
            if js.get("status") is False:
                if "rate" in str(js.get("message", "")).lower():
                    time.sleep(3 * (attempt + 1)); continue
                print("  refused:", str(js.get("message"))[:120]); return []
            return js.get("data") or []
        except urllib.error.HTTPError as e:
            if e.code in (403, 429):
                time.sleep(3 * (attempt + 1)); continue
            print("  HTTP", e.code); return []
    return []


for name, tok in INDICES.items():
    rows, end = [], date.today()
    start_all = end - timedelta(days=DAYS)
    a = start_all
    while a <= end:
        b = min(end, a + timedelta(days=27))
        part = candles(tok, f"{a} 09:15", f"{b} 15:30")
        rows += part
        print(f"{name} {a}..{b}: {len(part)} bars", flush=True)
        a = b + timedelta(days=1)
        time.sleep(1.2)
    df = pd.DataFrame(rows, columns=["t", "open", "high", "low", "close", "volume"])
    df["t"] = pd.to_datetime(df["t"])
    df = df.drop_duplicates("t").set_index("t").sort_index()
    df.to_pickle(os.path.join(OUT, f"{name}_1m.pkl"))
    print(f"{name}: {len(df)} bars, {df.index.normalize().nunique()} sessions, {df.index[0]} -> {df.index[-1]}", flush=True)
