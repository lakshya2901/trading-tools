#!/usr/bin/env python
"""
SMC Order Block strategy for OpenAlgo's /python tab.

Fetches intraday candles from OpenAlgo's local API, detects bullish/bearish
order blocks with smartmoneyconcepts' smc.ob(), and trades the first touch of a
fresh block. Long on a bullish OB, short on a bearish OB.

SAFETY: the script reads the server's analyzer status each loop and refuses to
send orders in LIVE mode unless the parameter ALLOW_LIVE=1 is set. Leave it
unset until the Analyzer (sandbox) run has verified the logic.
Toggle Analyzer Mode in the OpenAlgo UI (top bar) or via /api/v1/analyzer/toggle.

Parameters (env vars, settable in the /python upload form):
  SYMBOL, INTERVAL (default 5m), QUANTITY, PRODUCT, SWING_LENGTH, ALLOW_LIVE
"""
import os
import time
from datetime import datetime, timedelta

import pandas as pd
import requests
from openalgo import api
from smartmoneyconcepts import smc

API_KEY = os.getenv("OPENALGO_API_KEY", "")
HOST = os.getenv("HOST_SERVER") or os.getenv("OPENALGO_HOST", "http://127.0.0.1:5000")
WS_URL = os.getenv("WEBSOCKET_URL", "ws://127.0.0.1:8765")

SYMBOL = os.getenv("SYMBOL", "SBIN")
EXCHANGE = os.getenv("OPENALGO_STRATEGY_EXCHANGE", os.getenv("EXCHANGE", "NSE"))
INTERVAL = os.getenv("INTERVAL", "5m")
QUANTITY = int(os.getenv("QUANTITY", "1"))
PRODUCT = os.getenv("PRODUCT", "MIS")
SWING_LENGTH = int(os.getenv("SWING_LENGTH", "10"))
ALLOW_LIVE = os.getenv("ALLOW_LIVE", "0") == "1"
POLL_SECONDS = int(os.getenv("POLL_SECONDS", "30"))
STRATEGY = "SMC Order Block"

if not API_KEY:
    raise SystemExit("OPENALGO_API_KEY not set (run this from the /python tab)")

client = api(api_key=API_KEY, host=HOST, ws_url=WS_URL)


def analyzer_on() -> bool:
    r = requests.post(f"{HOST}/api/v1/analyzer", json={"apikey": API_KEY}, timeout=10)
    r.raise_for_status()
    return bool(r.json()["data"]["analyze_mode"])


def fetch_candles() -> pd.DataFrame:
    today = datetime.now()
    df = client.history(
        symbol=SYMBOL,
        exchange=EXCHANGE,
        interval=INTERVAL,
        start_date=(today - timedelta(days=5)).strftime("%Y-%m-%d"),
        end_date=today.strftime("%Y-%m-%d"),
    )
    if not isinstance(df, pd.DataFrame):  # error dict
        raise RuntimeError(f"history failed: {df}")
    return df[["open", "high", "low", "close", "volume"]].astype(float).reset_index(drop=True)


def latest_signal(df: pd.DataFrame):
    """Return (side, ob_row) if the last closed candle touched an unmitigated OB."""
    swings = smc.swing_highs_lows(df, swing_length=SWING_LENGTH)
    ob = smc.ob(df, swings, close_mitigation=False)
    last = len(df) - 2  # last fully closed candle (df[-1] is still forming)
    c = df.iloc[last]
    # Walk back through blocks; skip ones already mitigated (MitigatedIndex > 0).
    for i in range(last - 1, -1, -1):
        row = ob.iloc[i]
        if pd.isna(row["OB"]):
            continue
        mitigated = row["MitigatedIndex"]
        if mitigated and mitigated > 0 and mitigated <= last - 0:
            continue
        top, bottom = row["Top"], row["Bottom"]
        if row["OB"] == 1 and c["low"] <= top and c["close"] >= bottom:
            return "BUY", row
        if row["OB"] == -1 and c["high"] >= bottom and c["close"] <= top:
            return "SELL", row
    return None, None


def main():
    print(f"{STRATEGY} started: {SYMBOL} {EXCHANGE} {INTERVAL} qty={QUANTITY} "
          f"allow_live={ALLOW_LIVE}", flush=True)
    last_signal_bar = None
    while True:
        try:
            sandbox = analyzer_on()
            df = fetch_candles()
            side, row = latest_signal(df)
            bar = df.index[-2]
            if side and bar != last_signal_bar:
                mode = "ANALYZER" if sandbox else "LIVE"
                print(f"[{datetime.now():%H:%M:%S}] {side} signal "
                      f"OB zone {row['Bottom']:.2f}-{row['Top']:.2f} mode={mode}", flush=True)
                if not sandbox and not ALLOW_LIVE:
                    print("LIVE mode and ALLOW_LIVE!=1: order NOT sent.", flush=True)
                else:
                    resp = client.placeorder(
                        strategy=STRATEGY, symbol=SYMBOL, exchange=EXCHANGE,
                        action=side, price_type="MARKET", product=PRODUCT,
                        quantity=QUANTITY,
                    )
                    print(f"order response: {resp}", flush=True)
                last_signal_bar = bar
        except Exception as e:  # keep running; log and retry
            print(f"error: {e}", flush=True)
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
