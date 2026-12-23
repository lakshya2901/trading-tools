"""Order-flow scores for Smart Money, read from Trade Easy Flow running on this computer (port 4600).

Trade Easy Flow scores every F&O stock on five order-flow checks (price against VWAP and POC, buy share, cumulative delta, book
imbalance, futures open-interest build-up) and on its order-block zone. This only reads its public local snapshot; when
Trade Easy Flow is not running the answer says so and Smart Money keeps ranking by price structure.
"""
import json
import os
import time
import urllib.request

URL = os.environ.get("TREDYE_URL", "http://127.0.0.1:4600") + "/api/ob/live/snapshot?sort=SETUP_SCORE"
_C = {"t": 0, "v": None}


def snapshot():
    if _C["v"] and time.time() - _C["t"] < 5:
        return _C["v"]
    try:
        with urllib.request.urlopen(urllib.request.Request(URL, headers={"User-Agent": "TradeEasy"}), timeout=8) as r:
            d = json.loads(r.read())
        out = {}
        for s in d.get("stocks", []):
            f = s.get("f") or {}
            out[s["s"]] = {"setup": s.get("setupScore"), "agree": s.get("flowAgree"), "total": s.get("flowTotal") or 5, "side": s.get("flowSide"),
                           "bu": s.get("bu"), "cr": s.get("flowCr"), "cvd": f.get("cvd"), "buy": f.get("bp"), "imb": f.get("imb"), "ob": s.get("obStr")}
        v = {"ok": True, "stocks": out, "status": (d.get("meta") or {}).get("status"), "n": len(out), "time": time.time()}
        _C["good"] = v
    except Exception as e:
        good = _C.get("good")
        if good and time.time() - good["time"] < 120:         # one slow answer must not switch the ranking off
            _C.update(t=time.time(), v={**good, "stale": True})
            return _C["v"]
        v = {"ok": False, "stocks": {}, "error": "Trade Easy Flow is not running on this computer (start both with ./trading.sh start).", "detail": str(e)[:120]}
    _C.update(t=time.time(), v=v)
    return v
