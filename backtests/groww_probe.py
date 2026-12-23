"""Small read-only probe of Groww's data API. Credentials come from the environment and are never printed or saved."""
import hashlib, json, os, sys, time, urllib.parse, urllib.request

KEY, SECRET = os.environ["GROWW_KEY"].strip(), os.environ["GROWW_SECRET"].strip()
B = "https://api.groww.in/v1"


def call(method, url, headers, body=None):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or b"{}"), dict(r.headers)
    except urllib.error.HTTPError as e:
        txt = e.read().decode("utf8", "ignore")
        try:
            return e.code, json.loads(txt), dict(e.headers)
        except Exception:
            return e.code, {"raw": txt[:300]}, dict(e.headers)


def token():
    ts = str(int(time.time()))
    chk = hashlib.sha256((SECRET + ts).encode()).hexdigest()
    st, js, _ = call("POST", f"{B}/token/api/access", {"Authorization": f"Bearer {KEY}", "Content-Type": "application/json", "Accept": "application/json", "X-API-VERSION": "1.0"},
                     {"key_type": "approval", "checksum": chk, "timestamp": ts})
    t = js.get("token") or (js.get("payload") or {}).get("token")
    print("login (key + secret):", st, "ok" if t else {k: v for k, v in js.items() if k != "token"})
    return t


def get(tok, path, **q):
    return call("GET", f"{B}{path}?{urllib.parse.urlencode(q)}", {"Authorization": f"Bearer {tok}", "Accept": "application/json", "X-API-VERSION": "1.0"})


if __name__ == "__main__":
    tok = token()
    if not tok:
        sys.exit(1)
    st, js, h = get(tok, "/historical/expiries", exchange="NSE", underlying_symbol="RELIANCE", year=2026)
    print("expiries RELIANCE 2026:", st, (js.get("payload") or js).get("expiries") if st == 200 else js)
    rate = {k: v for k, v in h.items() if "limit" in k.lower() or "retry" in k.lower()}
    print("rate headers:", rate or "none shown")
    exp = ((js.get("payload") or {}).get("expiries") or [])
    exp = [e for e in exp if e <= "2026-12-22"]
    if exp:
        e = exp[-1]
        st, js2, _ = get(tok, "/historical/contracts", exchange="NSE", underlying_symbol="RELIANCE", expiry_date=e)
        cs = (js2.get("payload") or {}).get("contracts") or []
        print("contracts for", e, ":", st, len(cs), cs[:3], "...", cs[-2:])
        ce = [c for c in cs if c.endswith("-CE")]
        if ce:
            sym = ce[len(ce) // 2]
            st, js3, _ = get(tok, "/historical/candles", exchange="NSE", segment="FNO", groww_symbol=sym, start_time="2026-12-15 09:15:00", end_time="2026-12-18 15:30:00", candle_interval="5minute")
            c = (js3.get("payload") or {}).get("candles") or []
            print("candles", sym, ":", st, len(c), "bars", c[:2] if c else js3)
