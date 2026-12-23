"""Minimal read-only Groww data client: login with the API key and secret from the environment, then GET with pacing and retries.
Nothing is written except the data the caller caches; the credentials are never printed or saved."""
import hashlib
import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

B = "https://api.groww.in/v1"
_L = threading.Lock()
_S = {"token": None, "next": 0.0}
GAP = 0.25


def _http(method, url, headers, body=None):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=40) as r:
        return json.loads(r.read() or b"{}")


def login():
    key, secret = os.environ["GROWW_KEY"].strip(), os.environ["GROWW_SECRET"].strip()
    ts = str(int(time.time()))
    js = _http("POST", f"{B}/token/api/access", {"Authorization": f"Bearer {key}", "Content-Type": "application/json", "Accept": "application/json",
                                                 "X-API-VERSION": "1.0"}, {"key_type": "approval", "checksum": hashlib.sha256((secret + ts).encode()).hexdigest(), "timestamp": ts})
    t = js.get("token")
    if not t:
        raise SystemExit("Groww refused the login: " + str({k: v for k, v in js.items() if k != "token"})[:200])
    _S["token"] = t
    return True


def get(path, **q):
    url = f"{B}{path}?{urllib.parse.urlencode(q)}"
    for attempt in range(8):
        with _L:
            wait = max(0.0, _S["next"] - time.time())
            _S["next"] = max(_S["next"], time.time()) + GAP
        if wait:
            time.sleep(wait)
        try:
            return _http("GET", url, {"Authorization": f"Bearer {_S['token']}", "Accept": "application/json", "X-API-VERSION": "1.0"})
        except urllib.error.HTTPError as e:
            if e.code == 429 or e.code >= 500:
                time.sleep(min(30, 1.5 * 2 ** attempt))
                continue
            return {"status": "FAILURE", "http": e.code, "payload": {}}
        except Exception:
            time.sleep(2)
    return {"status": "FAILURE", "payload": {}}


def candles(symbol, segment, start, end, interval="1minute"):
    js = get("/historical/candles", exchange="NSE", segment=segment, groww_symbol=symbol, start_time=start, end_time=end, candle_interval=interval)
    return (js.get("payload") or {}).get("candles") or [], js
