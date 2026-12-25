"""The brokers Trade Easy can take live prices from: how to log in, how to ask for prices, how to read the answer.

Every broker is one small class. Market data only: nothing in this file can place, change or cancel an order.
Login addresses and price formats follow each broker's own public API documentation (linked in `docs`).

  kind "ws"    one live connection, the broker pushes every change
  kind "rest"  the broker is asked again and again, as fast as its limits allow

  daily False  Trade Easy logs in by itself every day (with your TOTP secret or a long-lived token)
  daily True   the broker insists that you log in on its own website once a day; the page gives you the button"""
import base64
import csv
import gzip
import hashlib
import hmac
import io
import json
import os
import re
import struct
import time
import urllib.error
import urllib.parse
import urllib.request

from sm import market as M

DIR = M.DATA / "brokers"
PORT = int(os.environ.get("MARKETLAB_PORT", "8810"))
INDICES = ("NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX")
NSE_INDEX_TOKENS = {"NIFTY": "26000", "BANKNIFTY": "26009", "FINNIFTY": "26037", "MIDCPNIFTY": "26074"}
qs = urllib.parse.quote


class Refused(ValueError):
    """The broker said no to the login or the token: ask the user, do not hammer the broker."""


class NoData(Refused):
    """The login works but the account has no market-data access."""


# ------------------------------------------------------------------------------------------------ small helpers
def _message(body):
    """The human sentence inside a broker's error answer, whatever it is called there."""
    try:
        d = json.loads(body)
    except Exception:
        return ""
    stack = [d]
    while stack:
        x = stack.pop(0)
        if isinstance(x, dict):
            for k in ("message", "errorMessage", "emsg", "errMsg", "Message", "error_message", "remarks", "description"):
                if isinstance(x.get(k), str) and x[k].strip():
                    return x[k].strip()[:160]
            stack += [v for v in x.values() if isinstance(v, (dict, list))]
        elif isinstance(x, list):
            stack += x[:3]
    return ""


def call(who, url, headers=None, body=None, form=None, text=None, timeout=20):
    """One HTTPS request, JSON back. Raises Refused / ValueError with a sentence the user can act on."""
    h = {"Accept": "application/json", "User-Agent": "TradeEasy/3", **(headers or {})}
    data = None
    if body is not None:
        data = json.dumps(body).encode(); h.setdefault("Content-Type", "application/json")
    elif form is not None:
        data = urllib.parse.urlencode(form).encode(); h.setdefault("Content-Type", "application/x-www-form-urlencoded")
    elif text is not None:
        data = text.encode(); h.setdefault("Content-Type", "text/plain")
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=data, headers=h), timeout=timeout) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        msg = _message(e.read() or b"") or f"HTTP {e.code}"
        if e.code in (400, 401, 403):
            raise Refused(f"{who} refused: {msg}")
        if e.code == 429:
            raise ValueError(f"{who} asked to slow down (too many requests). Trying again in a moment.")
        raise ValueError(f"{who} answered with an error: {msg}")
    except Exception as e:
        raise ValueError(f"Could not reach {who} ({type(e).__name__}). Check your internet connection.")
    try:
        return json.loads(raw)
    except Exception:
        raise ValueError(f"{who} sent an answer that could not be read. Try again in a minute.")


def totp(secret):
    sec = re.sub(r"[\s-]", "", secret).upper()
    try:
        key = base64.b32decode(sec + "=" * (-len(sec) % 8))
    except Exception:
        raise Refused("The TOTP secret is not valid. It is the long text key shown next to the QR code, not the 6-digit code.")
    h = hmac.new(key, struct.pack(">Q", int(time.time()) // 30), hashlib.sha1).digest()
    o = h[-1] & 15
    return str((struct.unpack(">I", h[o:o + 4])[0] & 0x7fffffff) % 1000000).zfill(6)


def sha(*parts):
    return hashlib.sha256("".join(parts).encode()).hexdigest()


def num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


_NSE = {"t": 0, "d": {}}


def nse_list():
    """NSE symbol -> [exchange token, ISIN]. All brokers use NSE's own token, so one small public list serves them all."""
    if _NSE["d"] and time.time() - _NSE["t"] < 12 * 3600:
        return _NSE["d"]
    DIR.mkdir(parents=True, exist_ok=True)
    f = DIR / "nse.json"
    if not f.exists() or time.time() - f.stat().st_mtime > 20 * 3600:
        d = {}
        ua = {"User-Agent": "TradeEasy/3"}
        try:
            raw = urllib.request.urlopen(urllib.request.Request("https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz", headers=ua), timeout=60).read()
            for x in json.loads(gzip.decompress(raw)):
                if x.get("segment") == "NSE_EQ" and x.get("trading_symbol") and (x.get("instrument_type") == "EQ" or x["trading_symbol"] not in d):
                    d[x["trading_symbol"]] = [str(x["exchange_token"]), x.get("isin") or ""]
        except Exception:
            try:
                raw = urllib.request.urlopen(urllib.request.Request("https://api.kite.trade/instruments/NSE", headers=ua), timeout=60).read().decode()
                d = {r["tradingsymbol"]: [r["exchange_token"], ""] for r in csv.DictReader(io.StringIO(raw)) if r["segment"] == "NSE"}
            except Exception:
                pass
        if len(d) > 1000:
            f.write_text(json.dumps(d))
        elif not f.exists():
            raise ValueError("Could not download the NSE stock list. Check your internet connection.")
    _NSE.update(t=time.time(), d=json.loads(f.read_text()))
    return _NSE["d"]


def chunks(seq, n):
    seq = list(seq)
    return [seq[i:i + n] for i in range(0, len(seq), n)]


def field(key, label, hint, secret=True):
    return {"key": key, "label": label, "hint": hint, "secret": secret}


# ------------------------------------------------------------------------------------------------ the base
class Broker:
    id = name = site = docs = color = ""
    cost = free = speed = ""
    kind = "ws"
    daily = False
    tested = False            # True once it has run with a real account
    ready = ()                # what to keep at hand
    fields = ()
    steps = ()                # the tutorial: (title, text with <b>/<code>/<a>)
    gap = 0.25                # rest: seconds between two requests
    every = 1.0               # rest: at least this many seconds per round
    ping = None               # ws: (seconds, message)
    limit = 990               # most symbols the app asks this broker for
    shard = None              # ws: most symbols one connection carries; more symbols open more connections

    def redirect(self):
        return f"http://127.0.0.1:{PORT}/broker/{self.id}/callback"

    def login(self, k):
        """Keys -> session. Raises Refused with the broker's own words when they are wrong."""
        raise NotImplementedError

    def login_url(self, k, state):
        return None

    def exchange(self, k, q):
        """Daily brokers: the values that came back on the redirect address -> session."""
        raise NotImplementedError

    def wire(self, symbols):
        """Our symbol -> the broker's name for it. Default: NSE's own token."""
        d = nse_list()
        return {**{s: t for s, t in NSE_INDEX_TOKENS.items()}, **{s: d[s][0] for s in symbols if s in d}}

    def key(self, sym, v):
        """The name `parse` gives back for this symbol (some brokers number indices and stocks separately)."""
        return v

    # ws brokers
    def ws(self, k, s):
        raise NotImplementedError

    def on_open(self, ws, k, s, w):
        self.subscribe(ws, w)
        return True           # True: subscribed, live

    def subscribe(self, ws, w):
        raise NotImplementedError

    def parse(self, msg):
        """One message -> [(wire name, tick)]"""
        return []

    # rest brokers
    def sweep(self, k, s, w, memo):
        """One round over all symbols: yields a list of (symbol, tick) after each request."""
        raise NotImplementedError

    def card(self):
        """What the page shows about this broker (no keys here, ever)."""
        return {"id": self.id, "name": self.name, "site": self.site, "docs": self.docs, "color": self.color, "cost": self.cost, "free": self.free,
                "speed": self.speed, "daily": self.daily, "tested": self.tested, "ready": list(self.ready), "fields": list(self.fields),
                "steps": [list(x) for x in self.steps], "redirect": self.redirect() if self.daily else None}


def a(url, text=None):
    return f'<a href="{url}" target="_blank" rel="noopener">{text or urllib.parse.urlparse(url).netloc}</a>'


TEST = ("Paste and test", "Paste the values in the boxes below and press <b>Test &amp; save</b>. Trade Easy logs in once to check them; only if that works are they saved.")


def DAILY(b):
    return ("Paste, save, log in", f"Paste the two values below and press <b>Save &amp; log in</b>. {b}'s own login page opens; log in there. You come back to Trade Easy and the prices start. "
            f"{b} asks for this login <b>once every day</b>: just press the blue <b>Log in</b> button at the top.")


def REDIRECT(b):
    return f'<code class="copy">http://127.0.0.1:{PORT}/broker/{b}/callback</code>'


# ------------------------------------------------------------------------------------------------ Angel One
def _smart_packet(b, off=0):
    """Angel One and mStock: the same little-endian packet, prices in paise."""
    if len(b) < off + 51:
        return None
    tok = b[off + 2:off + 27].split(b"\x00", 1)[0].decode("ascii", "ignore")
    t_ms, ltp = struct.unpack_from("<qq", b, off + 35)
    k = {"ltp": ltp / 100, "t": t_ms / 1000}
    if b[off] >= 2 and len(b) >= off + 123:
        o, h, l, c = struct.unpack_from("<qqqq", b, off + 91)
        k.update(vol=struct.unpack_from("<q", b, off + 67)[0], open=o / 100, high=h / 100, low=l / 100, prev=c / 100)
    return tok, k


class Angel(Broker):
    id, name, color = "angel", "Angel One", "#f97316"
    site, docs = "https://smartapi.angelone.in/", "https://smartapi.angelone.in/docs"
    cost, free, speed = "Free", True, "Every tick, live"
    tested = True
    ready = ("Your Angel One client code", "Your 4-digit MPIN", "Your phone, for one OTP")
    fields = (field("api_key", "API key", "From My Apps on smartapi.angelone.in"), field("client_code", "Client code", "Your Angel One login ID", False),
              field("mpin", "MPIN", "The 4-digit PIN you log in with"), field("totp_secret", "TOTP secret", "The text key under the QR code, not the 6-digit code"))
    steps = (
        ("Open SmartAPI", f"Go to {a('https://smartapi.angelone.in/')} and log in with your Angel One client code. The first time it asks you to sign up once."),
        ("Create an app", "Open <b>My Apps</b> → <b>Create an App</b>. Choose <b>Market Feeds API</b>, type any name, put <code class=\"copy\">https://127.0.0.1</code> as the redirect URL and save."),
        ("Copy the API key", "The new app shows an <b>API key</b>. Copy it: it goes in the first box below."),
        ("Switch on TOTP", f"Open {a('https://smartapi.angelone.in/enable-totp', 'smartapi.angelone.in/enable-totp')}, enter client code, MPIN and the OTP. Copy the <b>text key shown under the QR code</b>: that is your TOTP secret."),
        TEST)
    ping = (25, "ping")
    shard, limit = 950, 2850      # SmartAPI: about 1,000 symbols a connection, 3 connections an account

    def login(self, k):
        h = {"X-UserType": "USER", "X-SourceID": "WEB", "X-ClientLocalIP": "127.0.0.1", "X-ClientPublicIP": "127.0.0.1",
             "X-MACAddress": "00:00:00:00:00:00", "X-PrivateKey": k["api_key"]}
        r = call(self.name, "https://apiconnect.angelone.in/rest/auth/angelbroking/user/v1/loginByPassword", h,
                 body={"clientcode": k["client_code"], "password": k["mpin"], "totp": totp(k["totp_secret"])})
        d = r.get("data") or {}
        if not r.get("status") or not d.get("feedToken"):
            raise Refused(f"Angel One refused the login: {r.get('message') or 'unknown reason'} {r.get('errorcode') or ''}".strip())
        return {"jwt": d["jwtToken"], "feed": d["feedToken"]}

    def wire(self, symbols):
        d = nse_list()
        ix = {"NIFTY": "99926000", "BANKNIFTY": "99926009", "FINNIFTY": "99926037", "MIDCPNIFTY": "99926074", "SENSEX": "99919000"}
        return {**ix, **{s: d[s][0] for s in symbols if s in d}}

    def ws(self, k, s):
        return "wss://smartapisocket.angelone.in/smart-stream", [f"Authorization: Bearer {s['jwt']}", f"x-api-key: {k['api_key']}",
                                                                 f"x-client-code: {k['client_code']}", f"x-feed-token: {s['feed']}"]

    def subscribe(self, ws, w):
        bse = [t for s, t in w.items() if s == "SENSEX"]
        lst = [{"exchangeType": 1, "tokens": [t for s, t in w.items() if s != "SENSEX"]}] + ([{"exchangeType": 3, "tokens": bse}] if bse else [])
        ws.send(json.dumps({"correlationID": "marketlab01", "action": 1, "params": {"mode": 2, "tokenList": lst}}))

    def parse(self, msg):
        p = None if isinstance(msg, str) else _smart_packet(msg)
        return [p] if p else []


# ------------------------------------------------------------------------------------------------ Zerodha
class Zerodha(Broker):
    id, name, color = "zerodha", "Zerodha", "#e5484d"
    site, docs = "https://developers.kite.trade/", "https://kite.trade/docs/connect/v3/"
    cost, free, speed = "₹500 a month (Kite Connect plan; the free Personal plan has no market data)", False, "Every tick, live"
    daily = True
    ready = ("Your Zerodha client ID", "A Kite Connect subscription (₹500 a month)", "Your Kite password and app code, for the daily login")
    fields = (field("api_key", "API key", "From My Apps on developers.kite.trade"), field("api_secret", "API secret", "Press Show API secret on the same page"))
    steps = (
        ("Make a developer account", f"Go to {a('https://developers.kite.trade/signup', 'developers.kite.trade/signup')} and sign up. This is separate from your Zerodha trading login."),
        ("Choose the right plan", "Take the paid <b>Connect</b> plan (₹500 a month). The free <b>Personal</b> plan does not include live prices, so it will not work here. Zerodha gives the fee back as credits to people who trade actively."),
        ("Create an app", f"Press <b>Create new app</b>. Type any name and your Zerodha client ID. As <b>Redirect URL</b> paste exactly: {REDIRECT('zerodha')}"),
        ("Copy the two keys", "Open the app and copy the <b>API key</b> and the <b>API secret</b>."),
        DAILY("Zerodha"))

    def login_url(self, k, state):
        return "https://kite.zerodha.com/connect/login?v=3&api_key=" + qs(k["api_key"])

    def exchange(self, k, q):
        rt = q.get("request_token")
        if not rt:
            raise Refused("Zerodha did not send a login token back. Press Log in and try once more.")
        r = call(self.name, "https://api.kite.trade/session/token", {"X-Kite-Version": "3"},
                 form={"api_key": k["api_key"], "request_token": rt, "checksum": sha(k["api_key"], rt, k["api_secret"])})
        return {"token": r["data"]["access_token"]}

    def wire(self, symbols):
        d = nse_list()
        ix = {"NIFTY": 256265, "BANKNIFTY": 260105, "FINNIFTY": 257801, "MIDCPNIFTY": 288009, "SENSEX": 265}
        return {**ix, **{s: int(d[s][0]) * 256 + 1 for s in symbols if s in d}}

    def ws(self, k, s):
        return f"wss://ws.kite.trade?api_key={qs(k['api_key'])}&access_token={qs(s['token'])}", []

    def subscribe(self, ws, w):
        for part in chunks(w.values(), 500):
            ws.send(json.dumps({"a": "subscribe", "v": part}))
            ws.send(json.dumps({"a": "mode", "v": ["quote", part]}))

    def parse(self, msg):
        if isinstance(msg, str) or len(msg) < 4:
            return []                            # order messages are text; one byte is a heartbeat
        out, off = [], 2
        for _ in range(struct.unpack_from(">H", msg, 0)[0]):
            if off + 2 > len(msg):
                break
            n = struct.unpack_from(">H", msg, off)[0]
            p = msg[off + 2:off + 2 + n]
            off += 2 + n
            if len(p) < 8:
                continue
            v = struct.unpack(f">{len(p) // 4}i", p[:len(p) // 4 * 4])
            k = {"ltp": v[1] / 100}
            if len(p) in (28, 32):               # an index
                k.update(high=v[2] / 100, low=v[3] / 100, open=v[4] / 100, prev=v[5] / 100)
            elif len(p) >= 44:
                k.update(vol=v[4], open=v[7] / 100, high=v[8] / 100, low=v[9] / 100, prev=v[10] / 100)
            out.append((v[0], k))
        return out


# ------------------------------------------------------------------------------------------------ Upstox
class Upstox(Broker):
    id, name, color = "upstox", "Upstox", "#7c3aed"
    site, docs = "https://account.upstox.com/developer/apps", "https://upstox.com/developer/api-documentation/analytics-token"
    cost, free, speed = "Free", True, "About every 2 seconds"
    kind = "rest"
    ready = ("Your Upstox login",)
    fields = (field("token", "Analytics Token", "From the Analytics tab of Developer Apps"),)
    steps = (
        ("Open Developer Apps", f"Go to {a('https://account.upstox.com/developer/apps', 'account.upstox.com/developer/apps')} and log in to Upstox."),
        ("Open the Analytics tab", "At the top of that page choose <b>Analytics</b>. You do not need to create an app."),
        ("Generate the token", "Press <b>Generate Token</b> and confirm. This token is <b>read-only</b>: it can see prices but can never place an order. It is free and works for <b>one year</b>."),
        ("Copy it", "Copy the whole token. It is long, so use the copy button."),
        TEST)
    IX = {"NIFTY": "NSE_INDEX|Nifty 50", "BANKNIFTY": "NSE_INDEX|Nifty Bank", "FINNIFTY": "NSE_INDEX|Nifty Fin Service",
          "MIDCPNIFTY": "NSE_INDEX|NIFTY MID SELECT", "SENSEX": "BSE_INDEX|SENSEX"}

    def _get(self, s, path, keys, extra=""):
        u = f"https://api.upstox.com/v3/market-quote/{path}?instrument_key={qs(','.join(keys))}{extra}"
        r = call(self.name, u, {"Authorization": "Bearer " + s["token"]})
        return {v.get("instrument_token"): v for v in (r.get("data") or {}).values() if isinstance(v, dict)}

    def login(self, k):
        if not self._get({"token": k["token"]}, "ltp", [self.IX["NIFTY"]]):
            raise Refused("Upstox accepted the token but sent no price. Generate a fresh Analytics Token and try again.")
        return {"token": k["token"]}

    def wire(self, symbols):
        d = nse_list()
        return {**self.IX, **{s: "NSE_EQ|" + d[s][1] for s in symbols if s in d and d[s][1]}}

    def sweep(self, k, s, w, memo):
        back = {v: x for x, v in w.items()}
        full = time.time() - memo.get("full", 0) > 1800       # previous close: every half hour is plenty
        parts = chunks(w.values(), 400)
        self.every = max(2.0, len(parts) * 1.0)               # limit: 2,000 requests in 30 minutes
        for part in parts:
            got = self._get(s, "quotes", part) if full else self._get(s, "ohlc", part, "&interval=1d")
            out = []
            for key, v in got.items():
                o = (v.get("ohlc") if full else v.get("live_ohlc")) or {}
                t = {"ltp": num(v.get("last_price")), "open": num(o.get("open")), "high": num(o.get("high")), "low": num(o.get("low")),
                     "vol": num(v.get("volume") or o.get("volume"))}
                if full:
                    t["prev"] = num(v.get("prev_close_price"))
                if key in back:
                    out.append((back[key], t))
            yield out
        if full:
            memo["full"] = time.time()


# ------------------------------------------------------------------------------------------------ Dhan
class Dhan(Broker):
    id, name, color = "dhan", "Dhan", "#14b8a6"
    site, docs = "https://web.dhan.co/", "https://docs.dhanhq.co/api/v2/live-market-feed"
    cost, free, speed = "₹499 a month (Data APIs plan; the trading API alone has no prices)", False, "Every tick, live"
    ready = ("Your Dhan client ID", "Your Dhan PIN", "The Data APIs subscription (₹499 a month)")
    fields = (field("client_id", "Client ID", "The number in your Dhan profile", False), field("pin", "PIN", "The PIN you log in to Dhan with"),
              field("totp_secret", "TOTP secret", "The text code shown while setting up TOTP"))
    steps = (
        ("Open Dhan on the web", f"Log in at {a('https://web.dhan.co/')}. Click your <b>Profile</b> and open <b>Trading &amp; Data APIs</b>."),
        ("Subscribe to Data APIs", "On that page switch on the <b>Data APIs</b> plan (₹499 a month). Without it Dhan logs you in but sends no prices."),
        ("Set up TOTP", "Press <b>Setup TOTP</b> and confirm with the OTP. Dhan shows a QR code and a <b>text code</b>. Copy the text code: that is your TOTP secret."),
        ("Finish TOTP", "Add the same code to an authenticator app (Google Authenticator works) and type the first 6 digits back in Dhan to confirm."),
        TEST)

    def login(self, k):
        r = call(self.name, "https://auth.dhan.co/app/generateAccessToken?" + urllib.parse.urlencode(
            {"dhanClientId": k["client_id"], "pin": k["pin"], "totp": totp(k["totp_secret"])}), text="")
        if not r.get("accessToken"):
            raise Refused("Dhan refused the login: " + (_message(json.dumps(r)) or "check the client ID, PIN and TOTP secret"))
        return {"token": r["accessToken"]}

    def wire(self, symbols):
        d = nse_list()
        return {"NIFTY": 13, "BANKNIFTY": 25, "FINNIFTY": 27, "MIDCPNIFTY": 442, "SENSEX": 51, **{s: int(d[s][0]) for s in symbols if s in d}}

    def key(self, sym, v):
        return (0 if sym in INDICES else 1, v)       # an index and a stock may share a number: the segment tells them apart

    def ws(self, k, s):
        return f"wss://api-feed.dhan.co?version=2&token={qs(s['token'])}&clientId={qs(k['client_id'])}&authType=2", []

    def subscribe(self, ws, w):
        lst = [{"ExchangeSegment": "IDX_I" if s in INDICES else "NSE_EQ", "SecurityId": str(v)} for s, v in w.items()]
        for part in chunks(lst, 100):
            ws.send(json.dumps({"RequestCode": 17, "InstrumentCount": len(part), "InstrumentList": part}))

    def parse(self, msg):
        if isinstance(msg, str):
            return []
        out, off = [], 0
        while off + 8 <= len(msg):
            code, n, seg, sid = struct.unpack_from("<BhBi", msg, off)
            p = msg[off:off + n] if n >= 8 else msg[off:]
            off += n if n >= 8 else len(msg)
            if code == 50:
                why = struct.unpack_from("<h", p, 8)[0] if len(p) >= 10 else 0
                if why == 806:
                    raise NoData("Dhan says the Data APIs plan is not active on this account. Switch it on under Profile > Trading & Data APIs.")
                raise Refused(f"Dhan closed the connection (code {why}).")
            if code == 6 and len(p) >= 12:
                out.append(((seg, sid), {"prev": round(struct.unpack_from("<f", p, 8)[0], 2)}))
            elif code == 2 and len(p) >= 12:
                out.append(((seg, sid), {"ltp": round(struct.unpack_from("<f", p, 8)[0], 2)}))
            elif code == 4 and len(p) >= 50:
                ltp, vol = struct.unpack_from("<f", p, 8)[0], struct.unpack_from("<i", p, 22)[0]
                o, _, h, l = struct.unpack_from("<ffff", p, 34)
                out.append(((seg, sid), {"ltp": round(ltp, 2), "vol": vol, "open": round(o, 2), "high": round(h, 2), "low": round(l, 2)}))
        return out


# ------------------------------------------------------------------------------------------------ Groww
class Groww(Broker):
    id, name, color = "groww", "Groww", "#10b981"
    site, docs = "https://groww.in/trade-api", "https://groww.in/trade-api/docs"
    cost, free, speed = "₹499 a month + tax", False, "About every 3 to 5 seconds"
    kind = "rest"
    ready = ("Your Groww login", "A Groww Trading API subscription (₹499 a month + tax)")
    fields = (field("api_key", "TOTP token", "From Generate TOTP token on Groww's API keys page"), field("totp_secret", "TOTP secret", "Shown with the token, next to the QR code"))
    steps = (
        ("Subscribe to the API", f"Open {a('https://groww.in/trade-api', 'groww.in/trade-api')}, log in and take the Trading API subscription (₹499 a month + tax)."),
        ("Open the API keys page", f"Go to {a('https://groww.in/trade-api/api-keys', 'groww.in/trade-api/api-keys')}. In the app you reach it through Profile → Settings → <b>Trading APIs</b>."),
        ("Generate a TOTP token", "Press the small arrow beside <b>Generate API key</b> and choose <b>Generate TOTP token</b>. Type any name and press Continue."),
        ("Copy both values", "Copy the <b>TOTP token</b> and the <b>Secret</b>. With this pair Trade Easy can log in by itself every day."),
        TEST)

    def login(self, k):
        r = call(self.name, "https://api.groww.in/v1/token/api/access", {"Authorization": "Bearer " + k["api_key"], "X-API-VERSION": "1.0"},
                 body={"key_type": "totp", "totp": totp(k["totp_secret"])})
        t = r.get("token") or (r.get("payload") or {}).get("token")
        if not t:
            raise Refused("Groww refused the login: " + (_message(json.dumps(r)) or "check the TOTP token and secret"))
        return {"token": t}

    def wire(self, symbols):
        d = nse_list()
        ix = {"NIFTY": "NSE_NIFTY", "BANKNIFTY": "NSE_BANKNIFTY", "FINNIFTY": "NSE_FINNIFTY", "MIDCPNIFTY": "NSE_NIFTYMIDSELECT", "SENSEX": "BSE_SENSEX"}
        return {**ix, **{s: "NSE_" + s for s in symbols if s in d}}

    def _get(self, s, what, keys, bad):
        for _ in range(6):                        # one unknown symbol spoils a whole request: drop it and ask again
            keys = [x for x in keys if x not in bad]
            if not keys:
                return {}
            try:
                r = call(self.name, f"https://api.groww.in/v1/live-data/{what}?segment=CASH&exchange_symbols={qs(','.join(keys))}",
                         {"Authorization": "Bearer " + s["token"], "X-API-VERSION": "1.0"})
                return r.get("payload") or {}
            except Refused as e:
                m = re.search(r"[Ii]nvalid trading symbol:?\s*([\w&-]+)", str(e))
                hit = [x for x in keys if m and (x == m.group(1) or x.split("_", 1)[1] == m.group(1))]
                if not hit:
                    raise
                bad.update(hit)
                time.sleep(self.gap)
        return {}

    @staticmethod
    def _ohlc(v):
        if isinstance(v, dict):
            return {k: num(x) for k, x in v.items()}
        return {k: num(x) for k, x in re.findall(r"(open|high|low|close)\"?\s*:\s*\"?([\d.]+)", str(v))}

    def sweep(self, k, s, w, memo):
        back, bad = {v: x for x, v in w.items()}, memo.setdefault("bad", set())
        full = time.time() - memo.get("full", 0) > 120        # open / high / low / previous close: every 2 minutes
        for part in chunks(w.values(), 50):
            o = {key: self._ohlc(v) for key, v in self._get(s, "ohlc", part, bad).items()} if full else {}
            if full:
                time.sleep(self.gap)
            out = []
            for key, v in self._get(s, "ltp", part, bad).items():
                x = o.get(key) or {}
                if key in back:
                    out.append((back[key], {"ltp": num(v), "open": x.get("open"), "high": x.get("high"), "low": x.get("low"), "prev": x.get("close")}))
            yield out
        if full:
            memo["full"] = time.time()


# ------------------------------------------------------------------------------------------------ FYERS
class Fyers(Broker):
    id, name, color = "fyers", "FYERS", "#2563eb"
    site, docs = "https://myapi.fyers.in/dashboard", "https://fyers.in/api-docs/v3/"
    cost, free, speed = "Free (Prime is faster)", True, "About once a minute on the free plan, every second or two on Prime"
    kind, daily = "rest", True
    ready = ("Your FYERS client ID", "Your FYERS PIN and TOTP, for the daily login")
    fields = (field("api_key", "App ID", "Looks like XXXXXXXXXX-100", False), field("api_secret", "App secret", "Shown once, when the app is created"))
    steps = (
        ("Open the API dashboard", f"Go to {a('https://myapi.fyers.in/dashboard', 'myapi.fyers.in/dashboard')} and log in to FYERS."),
        ("Create a non-trading app", "Press <b>Create non-trading app</b>. That is the data-only kind: it cannot place orders and needs no static IP."),
        ("Fill in the form", f"Type any name. As <b>Redirect URL</b> paste exactly: {REDIRECT('fyers')} Accept the terms and press <b>Create</b>."),
        ("Copy the two keys", "Copy the <b>App ID</b> (it ends in <code>-100</code> or similar) and the <b>App Secret</b>."),
        DAILY("FYERS"))

    def login_url(self, k, state):
        return "https://api-t1.fyers.in/api/v3/generate-authcode?" + urllib.parse.urlencode(
            {"client_id": k["api_key"], "redirect_uri": self.redirect(), "response_type": "code", "state": state})

    def exchange(self, k, q):
        code = q.get("auth_code") or q.get("code")
        if not code or code == "200":
            raise Refused("FYERS did not send a login code back. Press Log in and try once more.")
        r = call(self.name, "https://api-t1.fyers.in/api/v3/validate-authcode",
                 body={"grant_type": "authorization_code", "appIdHash": sha(k["api_key"], ":", k["api_secret"]), "code": code})
        if not r.get("access_token"):
            raise Refused("FYERS refused the login: " + (r.get("message") or "unknown reason"))
        return {"token": r["access_token"]}

    def wire(self, symbols):
        d = nse_list()
        ix = {"NIFTY": "NSE:NIFTY50-INDEX", "BANKNIFTY": "NSE:NIFTYBANK-INDEX", "FINNIFTY": "NSE:FINNIFTY-INDEX",
              "MIDCPNIFTY": "NSE:MIDCPNIFTY-INDEX", "SENSEX": "BSE:SENSEX-INDEX"}
        return {**ix, **{s: f"NSE:{s}-EQ" for s in symbols if s in d}}

    def sweep(self, k, s, w, memo):
        back = {v: x for x, v in w.items()}
        h = {"Authorization": f"{k['api_key']}:{s['token']}"}

        def read(r):
            out = []
            for x in r.get("d") or []:
                v = x.get("v") or {}
                if x.get("n") in back and v.get("lp"):
                    out.append((back[x["n"]], {"ltp": num(v["lp"]), "open": num(v.get("open_price")), "high": num(v.get("high_price")),
                                               "low": num(v.get("low_price")), "prev": num(v.get("prev_close_price")), "vol": num(v.get("volume"))}))
            return out
        if memo.get("prime") is not False:        # Prime accounts may ask for 1,000 symbols at once: try it one time
            try:
                r = call(self.name, "https://api-t1.fyers.in/data/quotes", h, body={"symbols": list(w.values())[:1000]})
                got = read(r)
            except ValueError:
                got = []
            if len(got) > 50:
                memo["prime"], self.gap, self.every = True, 0.2, 1.5
                yield got
                return
            if memo.get("prime"):
                raise ValueError("FYERS did not answer. Trying again in a moment.")
            memo["prime"], self.gap, self.every = False, 5.0, 5.0      # free plan: 50 a request, 5,000 requests a day
            time.sleep(5)
        for part in chunks(w.values(), 50):
            r = call(self.name, "https://api-t1.fyers.in/data/quotes?symbols=" + qs(",".join(part)), h)
            if r.get("s") == "error":
                raise Refused("FYERS refused: " + (r.get("message") or "unknown reason"))
            yield read(r)


# ------------------------------------------------------------------------------------------------ Kotak Neo
class Kotak(Broker):
    id, name, color = "kotak", "Kotak Neo", "#dc2626"
    site, docs = "https://neo.kotaksecurities.com/", "https://www.kotakneo.com/platform/kotak-neo-trade-api/"
    cost, free, speed = "Free", True, "About every 8 to 12 seconds"
    kind, gap = "rest", 0.3
    ready = ("Your registered mobile number", "Your client code (UCC)", "Your 6-digit MPIN")
    fields = (field("access_token", "API access token", "From Trade API > Create application"), field("mobile", "Mobile number", "10 digits, the one registered with Kotak", False),
              field("ucc", "Client code (UCC)", "In your Neo profile, for example AB123", False), field("mpin", "MPIN", "The 6-digit PIN of the Neo app"),
              field("totp_secret", "TOTP secret", "The text key behind the QR code"))
    steps = (
        ("Open Trade API", f"Log in at {a('https://neo.kotaksecurities.com/')} or open the Kotak Neo app. Go to <b>More</b> → <b>Trade API</b>."),
        ("Create an application", "Press <b>Create application</b>, type any name, and copy the <b>token</b> it shows (letters and numbers with dashes)."),
        ("Register TOTP", "On the same page press <b>TOTP Registration</b> and verify with mobile number, OTP and client code. When the QR code appears, also copy its <b>text key</b> (in most authenticator apps: “enter key manually”). Then confirm with the 6 digits."),
        ("Find your client code", "Open your <b>Profile</b> in Neo. The 5-character client code there is your UCC."),
        TEST)
    IX = {"NIFTY": "nse_cm|Nifty 50", "BANKNIFTY": "nse_cm|Nifty Bank", "FINNIFTY": "nse_cm|Nifty Fin Service", "SENSEX": "bse_cm|SENSEX"}

    def login(self, k):
        mob = re.sub(r"\D", "", k["mobile"])[-10:]
        h = {"Authorization": k["access_token"], "neo-fin-key": "neotradeapi"}
        r = call(self.name, "https://mis.kotaksecurities.com/login/1.0/tradeApiLogin", h, body={"mobileNumber": "+91" + mob, "ucc": k["ucc"].upper(), "totp": totp(k["totp_secret"])})
        d = r.get("data") or {}
        if d.get("status") != "success":
            raise Refused("Kotak Neo refused the login: " + (_message(json.dumps(r)) or "check the mobile number, client code and TOTP secret"))
        r = call(self.name, "https://mis.kotaksecurities.com/login/1.0/tradeApiValidate", {**h, "sid": d["sid"], "Auth": d["token"]}, body={"mpin": k["mpin"]})
        d = r.get("data") or {}
        if d.get("status") != "success":
            raise Refused("Kotak Neo refused the MPIN: " + (_message(json.dumps(r)) or "check it and try again"))
        base = d.get("baseUrl") or "https://cis.kotaksecurities.com"
        host = urllib.parse.urlparse(base).hostname or ""
        if not base.startswith("https://") or not host.endswith(("kotaksecurities.com", "kotakneo.com")):
            raise Refused("Kotak Neo sent an address that is not its own. Nothing was sent there.")
        return {"base": base.rstrip("/")}

    def wire(self, symbols):
        d = nse_list()
        return {**self.IX, **{s: "nse_cm|" + d[s][0] for s in symbols if s in d}}

    def sweep(self, k, s, w, memo):
        for part in chunks(w.items(), 25):
            back = {}
            for sym, key in part:
                back[key.lower()] = sym
            r = call(self.name, f"{s['base']}/script-details/1.0/quotes/neosymbol/{qs(','.join(v for _, v in part), safe='|,')}/all", {"Authorization": k["access_token"]})
            if not isinstance(r, list):
                raise ValueError("Kotak Neo sent no prices: " + (_message(json.dumps(r)) or "unknown reason"))
            out = []
            for v in r:
                ex = str(v.get("exchange", ""))
                disp = re.sub(r"-(EQ|IN)$", "", str(v.get("display_symbol", "")))
                sym = back.get(f"{ex}|{v.get('exchange_token')}".lower()) or back.get(f"{ex}|{disp}".lower())
                o = v.get("ohlc") or {}
                if sym and num(v.get("ltp")):
                    out.append((sym, {"ltp": num(v["ltp"]), "open": num(o.get("open")), "high": num(o.get("high")), "low": num(o.get("low")),
                                      "prev": num(o.get("close")), "vol": num(v.get("last_volume"))}))
            yield out


# ------------------------------------------------------------------------------------------------ 5paisa
class FivePaisa(Broker):
    id, name, color = "fivepaisa", "5paisa", "#ea580c"
    site, docs = "https://xstream.5paisa.com/", "https://xstream.5paisa.com/dev-docs/"
    cost, free, speed = "Free", True, "Live, pushed by the broker"
    ready = ("Your 5paisa client code", "Your 5paisa PIN", "An authenticator app")
    fields = (field("api_key", "User key", "From Xstream API > Get API keys"), field("user_id", "User ID", "On the same page", False), field("api_secret", "Encryption key", "On the same page"),
              field("client_code", "Client code", "The number in your 5paisa profile", False), field("pin", "PIN", "The PIN you log in to 5paisa with"),
              field("totp_secret", "TOTP secret", "The text key shown while switching on TOTP"))
    steps = (
        ("Open the API page", f"Log in at {a('https://login.5paisa.com/')}. Click your name (top right) → <b>Xstream API</b> → <b>Get API Keys</b>."),
        ("Copy the three keys", "Copy <b>User Key</b>, <b>User ID</b> and <b>Encryption Key</b>. The page shows a few more; you only need these three."),
        ("Switch on TOTP", "In your 5paisa profile open the security settings and switch on <b>TOTP</b>. When the QR code appears, copy its <b>text key</b>, then confirm with the 6 digits from your authenticator app."),
        ("Find your client code", "Click your name again: the number shown there is your client code."),
        TEST)

    def login(self, k):
        u = "https://Openapi.5paisa.com/VendorsAPI/Service1.svc/"
        r = call(self.name, u + "TOTPLogin", body={"head": {"Key": k["api_key"]}, "body": {"Email_ID": k["client_code"], "TOTP": totp(k["totp_secret"]), "PIN": k["pin"]}})
        b = r.get("body") or {}
        if not b.get("RequestToken"):
            raise Refused("5paisa refused the login: " + (b.get("Message") or "check the client code, PIN and TOTP secret"))
        r = call(self.name, u + "GetAccessToken", body={"head": {"Key": k["api_key"]}, "body": {"RequestToken": b["RequestToken"], "EncryKey": k["api_secret"], "UserId": k["user_id"]}})
        b = r.get("body") or {}
        if not b.get("AccessToken"):
            raise Refused("5paisa refused the keys: " + (b.get("Message") or "check User Key, User ID and Encryption Key"))
        return {"token": b["AccessToken"]}

    def wire(self, symbols):
        d = nse_list()
        return {"NIFTY": 999920000, "BANKNIFTY": 999920005, "SENSEX": 999901, **{s: int(d[s][0]) for s in symbols if s in d}}

    def ws(self, k, s):
        srv = ""
        try:
            p = s["token"].split(".")[1]
            srv = json.loads(base64.urlsafe_b64decode(p + "=" * (-len(p) % 4))).get("RedirectServer", "")
        except Exception:
            pass
        host = {"A": "aopenfeed", "B": "bopenfeed"}.get(srv, "openfeed")
        return f"wss://{host}.5paisa.com/feeds/api/chat?Value1={qs(s['token'] + '|' + k['client_code'])}", []

    def on_open(self, ws, k, s, w):
        for part in chunks(w.items(), 100):
            ws.send(json.dumps({"Method": "MarketFeedV3", "Operation": "Subscribe", "ClientCode": k["client_code"],
                                "MarketFeedData": [{"Exch": "B" if x == "SENSEX" else "N", "ExchType": "C", "ScripCode": v} for x, v in part]}))
        return True

    def parse(self, msg):
        try:
            d = json.loads(msg)
        except Exception:
            return []
        return [(x["Token"], {"ltp": num(x.get("LastRate")), "open": num(x.get("OpenRate")), "high": num(x.get("High")), "low": num(x.get("Low")),
                              "prev": num(x.get("PClose")), "vol": num(x.get("TotalQty"))})
                for x in (d if isinstance(d, list) else [d]) if isinstance(x, dict) and x.get("Token") and x.get("LastRate")]


# ------------------------------------------------------------------------------------------------ mStock
class MStock(Broker):
    id, name, color = "mstock", "mStock (Mirae Asset)", "#f59e0b"
    site, docs = "https://www.mstock.com/trading-api", "https://tradingapi.mstock.com/"
    cost, free, speed = "Free", True, "Every tick, live"
    ready = ("Your mStock client code", "Your mStock password")
    fields = (field("api_key", "API key (Type B)", "From Products > Trading APIs"), field("client_code", "Client code", "Your mStock login ID", False),
              field("password", "Password", "Your mStock login password"), field("totp_secret", "TOTP secret", "From Generate TOTP on the same page"))
    steps = (
        ("Open Trading APIs", f"Go to {a('https://www.mstock.com/trading-api', 'mstock.com/trading-api')} and log in. Open the menu (top left) → <b>Products</b> → <b>Trading APIs</b>."),
        ("Generate an API key", "Press <b>Generate New API Key</b> and choose <b>Type B</b>. This matters: a Type A key does not work here. Copy the key."),
        ("Generate TOTP", "On the same page press <b>Generate TOTP</b> and copy the <b>text key</b> shown with the QR code."),
        TEST)

    def login(self, k):
        u, code = "https://api.mstock.trade/openapi/typeb/", totp(k["totp_secret"])
        r = call(self.name, u + "connect/login", {"X-Mirae-Version": "1"}, body={"clientcode": k["client_code"], "password": k["password"], "totp": code, "state": ""})
        d = r.get("data") or {}
        rt = d.get("refreshToken") or d.get("jwtToken")
        if not rt:
            raise Refused("mStock refused the login: " + (r.get("message") or "check the client code, password and TOTP secret"))
        r = call(self.name, u + "session/verifytotp", {"X-Mirae-Version": "1", "X-PrivateKey": k["api_key"]}, body={"refreshToken": rt, "totp": code})
        d = r.get("data") or {}
        if not d.get("jwtToken"):
            raise Refused("mStock refused the API key or TOTP: " + (r.get("message") or "use a Type B key"))
        return {"jwt": d["jwtToken"]}

    def wire(self, symbols):
        return {**super().wire(symbols), "SENSEX": "51"}

    def ws(self, k, s):
        return f"wss://ws.mstock.trade?API_KEY={qs(k['api_key'], safe='')}&ACCESS_TOKEN={qs(s['jwt'], safe='')}", []

    def on_open(self, ws, k, s, w):
        ws.send("LOGIN:" + s["jwt"])
        time.sleep(1)
        lst = [{"exchangeType": 1, "tokens": [t for x, t in w.items() if x != "SENSEX"]}, {"exchangeType": 3, "tokens": [w["SENSEX"]]}]
        ws.send(json.dumps({"correlationID": "marketlab01", "action": 1, "params": {"mode": 2, "tokenList": lst}}))
        return True

    def key(self, sym, v):
        return ("B" if sym == "SENSEX" else "N", v)

    def parse(self, msg):
        if isinstance(msg, str) or len(msg) < 55:
            return []
        n, size = struct.unpack_from("<HH", msg, 0)
        out = []
        for i in range(n):
            off = 4 + i * size
            if size < 51 or off + size > len(msg):
                break
            p = _smart_packet(msg[off:off + size])
            if p:
                out.append((("B" if msg[off + 1] == 3 else "N", p[0]), p[1]))
        return out


# ------------------------------------------------------------------------------------------------ Shoonya and Flattrade (the same engine)
class Noren(Broker):
    daily = True
    ping = (30, '{"t":"h"}')
    WS = ""

    def wire(self, symbols):
        return {**{s: "NSE|" + t for s, t in super().wire(symbols).items()}, "SENSEX": "BSE|1"}

    def ws(self, k, s):
        return self.WS, []

    def on_open(self, ws, k, s, w):
        ws.send(json.dumps({"t": "a", "uid": k["user_id"].upper(), "actid": k["user_id"].upper(), "source": "API", "accesstoken": s["token"]}))
        return False                              # wait for the "OK" before subscribing

    def subscribe(self, ws, w):
        for part in chunks(w.values(), 100):
            ws.send(json.dumps({"t": "t", "k": "#".join(part)}))

    def hello(self, msg):
        """True when this message is the login answer. Raises when the answer is no."""
        try:
            d = json.loads(msg)
        except Exception:
            return False
        if d.get("t") in ("tk", "tf", "h") or "s" not in d:
            return False
        if str(d["s"]).upper() != "OK":
            raise Refused(f"{self.name} refused today's login: " + (d.get("emsg") or "log in again"))
        return True

    def parse(self, msg):
        try:
            d = json.loads(msg)
        except Exception:
            return []
        if d.get("t") not in ("tk", "tf") or not d.get("tk"):
            return []
        return [(f"{d.get('e')}|{d['tk']}", {"ltp": num(d.get("lp")), "open": num(d.get("o")), "high": num(d.get("h")), "low": num(d.get("l")),
                                             "prev": num(d.get("c")), "vol": num(d.get("v"))})]


class Shoonya(Noren):
    id, name, color = "shoonya", "Shoonya (Finvasia)", "#0ea5e9"
    site, docs = "https://trade.shoonya.com/", "https://www.shoonya.com/api-documentation"
    cost, free, speed = "Free", True, "Every tick, live"
    WS = "wss://api.shoonya.com/NorenWSAPI/"
    ready = ("Your Shoonya user ID", "Your Shoonya password and OTP, for the daily login")
    fields = (field("user_id", "User ID", "Your Shoonya login ID", False), field("api_key", "Client ID", "From API Key in your profile menu", False), field("api_secret", "Secret code", "On the same page"))
    steps = (
        ("Open Shoonya on the web", f"Log in at {a('https://trade.shoonya.com/')}."),
        ("Open API Key", "Click your profile (top right) and choose <b>API Key</b>."),
        ("Set the redirect URL", f"As redirect URL paste exactly: {REDIRECT('shoonya')} If the page insists on https, use <code>https://127.0.0.1</code> and follow the note under the form after you log in."),
        ("Copy the keys", "Copy the <b>Client ID</b> and the <b>Secret code</b>."),
        DAILY("Shoonya"))

    def login_url(self, k, state):
        return "https://api.shoonya.com/OAuthlogin/authorize/oauth?client_id=" + qs(k["api_key"])

    def exchange(self, k, q):
        code = q.get("code")
        if not code:
            raise Refused("Shoonya did not send a login code back. Press Log in and try once more.")
        r = call(self.name, "https://api.shoonya.com/NorenWClientAPI/GenAcsTok", text="jData=" + json.dumps({"code": code, "checksum": sha(k["api_key"], k["api_secret"], code)}))
        if not r.get("access_token"):
            raise Refused("Shoonya refused the login: " + (r.get("emsg") or "unknown reason"))
        return {"token": r["access_token"]}


class Flattrade(Noren):
    id, name, color = "flattrade", "Flattrade", "#22c55e"
    site, docs = "https://wall.flattrade.in/", "https://pi.flattrade.in/docs"
    cost, free, speed = "Free", True, "Every tick, live"
    WS = "wss://piconnect.flattrade.in/PiConnectWSAPI/"
    ready = ("Your Flattrade client ID", "Your Flattrade password and TOTP, for the daily login", "Your internet IP address (Flattrade asks for it)")
    fields = (field("user_id", "Client ID", "Your Flattrade login ID, for example FT012345", False), field("api_key", "API key", "From Pi > API on Wall", False), field("api_secret", "API secret", "Press the eye icon next to the key"))
    steps = (
        ("Open Wall", f"Log in at {a('https://wall.flattrade.in/')}. In the top menu choose <b>Pi</b> → <b>API (v2)</b>."),
        ("Create a new API key", f"Press <b>Create new API key</b>. Flattrade asks for your IP address: search “what is my IP” and type the number you see. As <b>Redirect URL</b> paste exactly: {REDIRECT('flattrade')}"),
        ("Wait for approval", "The key first shows <b>Pending</b>. Come back when it says approved."),
        ("Copy the keys", "Press the eye icon and copy the <b>API key</b> and the <b>API secret</b>."),
        DAILY("Flattrade"))

    def login_url(self, k, state):
        return "https://auth.flattrade.in/?app_key=" + qs(k["api_key"])

    def exchange(self, k, q):
        code = q.get("code") or q.get("request_code")
        if not code:
            raise Refused("Flattrade did not send a login code back. Press Log in and try once more.")
        r = call(self.name, "https://authapi.flattrade.in/trade/apitoken", body={"api_key": k["api_key"], "request_code": code, "api_secret": sha(k["api_key"], code, k["api_secret"])})
        if not r.get("token"):
            raise Refused("Flattrade refused the login: " + (r.get("emsg") or "unknown reason"))
        return {"token": r["token"]}


# ------------------------------------------------------------------------------------------------ Paytm Money
class Paytm(Broker):
    id, name, color = "paytm", "Paytm Money", "#06b6d4"
    site, docs = "https://developer.paytmmoney.com/", "https://developer.paytmmoney.com/docs/"
    cost, free, speed = "See Paytm Money's current plan", None, "About every 3 to 5 seconds"
    kind, daily, gap, every = "rest", True, 0.5, 3.0
    ready = ("Your Paytm Money login, for the daily login",)
    fields = (field("api_key", "API key", "From My Apps on developer.paytmmoney.com"), field("api_secret", "API secret", "On the same page"))
    steps = (
        ("Open the developer site", f"Go to {a('https://developer.paytmmoney.com/')} and log in with your Paytm Money account."),
        ("Create an app", "Press <b>Create New App</b>. Choose <b>Trading API</b> and also <b>Live Broadcast API</b>."),
        ("Fill in the form", f"Type any name. As <b>Redirect URL</b> paste exactly: {REDIRECT('paytm')} Leave the postback URL empty."),
        ("Copy the two keys", "When the app says <b>Active</b>, open <b>My Apps</b> and copy the <b>API key</b> and <b>API secret</b>."),
        DAILY("Paytm Money"))

    def login_url(self, k, state):
        return "https://login.paytmmoney.com/merchant-login?" + urllib.parse.urlencode({"apiKey": k["api_key"], "state": state})

    def exchange(self, k, q):
        rt = q.get("requestToken") or q.get("request_token")
        if not rt:
            raise Refused("Paytm Money did not send a login token back. Press Log in and try once more.")
        r = call(self.name, "https://developer.paytmmoney.com/accounts/v2/gettoken", body={"api_key": k["api_key"], "api_secret_key": k["api_secret"], "request_token": rt})
        if not r.get("access_token"):
            raise Refused("Paytm Money refused the login: " + (_message(json.dumps(r)) or "unknown reason"))
        return {"token": r["access_token"]}

    def wire(self, symbols):
        d = nse_list()
        ix = {"NIFTY": "NSE:13:INDEX", "BANKNIFTY": "NSE:25:INDEX", "FINNIFTY": "NSE:27:INDEX", "MIDCPNIFTY": "NSE:442:INDEX", "SENSEX": "BSE:51:INDEX"}
        return {**ix, **{s: f"NSE:{d[s][0]}:EQUITY" for s in symbols if s in d}}

    def sweep(self, k, s, w, memo):
        ix = [(x, v) for x, v in w.items() if x in INDICES]        # asked apart: an index and a stock may share a number
        for part in [ix] + chunks([(x, v) for x, v in w.items() if x not in INDICES], 100):
            back = {v.split(":")[1]: x for x, v in part}
            r = call(self.name, "https://developer.paytmmoney.com/data/v1/price/live?mode=FULL&pref=" + qs(",".join(v for _, v in part)), {"x-jwt-token": s["token"]})
            out = []
            for v in r.get("data") or []:
                o, sym = v.get("ohlc") or {}, back.get(str(v.get("security_id", "")))
                if sym and num(v.get("last_price")):
                    out.append((sym, {"ltp": num(v["last_price"]), "open": num(o.get("open")), "high": num(o.get("high")), "low": num(o.get("low")),
                                      "prev": num(o.get("close")), "vol": num(v.get("volume_traded"))}))
            yield out


# ------------------------------------------------------------------------------------------------ Sahi
def _pb_read(buf):
    """A protobuf message -> {field number: [values]} (varints as ints, length-delimited as bytes). Enough for Sahi's tick stream."""
    out, i, n = {}, 0, len(buf)
    while i < n:
        key = shift = 0
        while True:
            b = buf[i]; i += 1
            key |= (b & 0x7f) << shift; shift += 7
            if not b & 0x80:
                break
        f, w = key >> 3, key & 7
        if w == 0:
            v = shift = 0
            while True:
                b = buf[i]; i += 1
                v |= (b & 0x7f) << shift; shift += 7
                if not b & 0x80:
                    break
            if v >= 1 << 63:
                v -= 1 << 64                  # int64 two's complement
        elif w == 2:
            ln = shift = 0
            while True:
                b = buf[i]; i += 1
                ln |= (b & 0x7f) << shift; shift += 7
                if not b & 0x80:
                    break
            v = bytes(buf[i:i + ln]); i += ln
        elif w == 1:
            v = bytes(buf[i:i + 8]); i += 8
        elif w == 5:
            v = bytes(buf[i:i + 4]); i += 4
        else:
            raise ValueError("unreadable message")
        out.setdefault(f, []).append(v)
    return out


def _pb_varint(n):
    out = bytearray()
    while True:
        b = n & 0x7f
        n >>= 7
        out.append(b | (0x80 if n else 0))
        if not n:
            return bytes(out)


def _pb_subscribe(mode, ids):
    """ClientMessage{ subscribe: Subscribe{ mode, instrument_ids (packed) } }"""
    packed = b"".join(_pb_varint(i) for i in ids)
    sub = b"\x08" + _pb_varint(mode) + b"\x12" + _pb_varint(len(packed)) + packed
    return b"\x0a" + _pb_varint(len(sub)) + sub


class Sahi(Broker):
    id, name, color = "sahi", "Sahi", "#6366f1"
    site, docs = "https://web.sahi.com/", "https://docs.sahi.com/"
    cost, free, speed = "Free", True, "Every tick, live"
    morning_reset = True          # a token lasts until 06:00 IST, so a login is renewed from the early morning, not at midnight
    ready = ("Your Sahi login", "A Sahi API key (free, made in SAHI web)")
    fields = (field("key_id", "Key id", "Starts with pk_", False), field("secret", "Secret", "Starts with sahi_sk_; shown only once"))
    steps = (
        ("Open the API Dashboard", f"Log in at {a('https://web.sahi.com/', 'web.sahi.com')}, click your profile picture (bottom left) and choose <b>API Dashboard</b>."),
        ("Create a key", "Press <b>Create API key</b>. Choose <b>Market data</b> access (prices only; it can then never place an order) and finish the two-factor check."),
        ("Copy both values", "Copy the <b>key id</b> (starts with <code>pk_</code>) and the <b>secret</b> (starts with <code>sahi_sk_</code>). The secret is shown <b>only once</b>."),
        ("Approve it each day", "A <b>Regular</b> key must be approved in the same dashboard every trading day (press <b>Approve</b>). A <b>TOTP</b> key approves itself, but Trade Easy cannot use those yet."),
        TEST)
    shard, limit = 990, 4950      # 1,000 symbols a connection, 5 connections a key
    WS = "wss://direct.sahi.com/v1/stream/marketdata"

    def login(self, k):
        from sx import sahi as SH            # the key and today's token live there: one copy for the ⚙ box, this feed and Trade Easy Flow
        ok, r = SH._mint({"keyId": k["key_id"], "secret": k["secret"]})
        if not ok:
            raise Refused(r)
        SH._D["token"] = r
        return {"token": r["value"]}

    def wire(self, symbols):
        from sx import sahi as SH
        if not SH.id_map():
            SH.refresh()
        ids = SH.id_map()
        return {**{s: str(ids[s]) for s in INDICES if s in ids}, **{s: str(ids[s]) for s in symbols if s in ids}}

    def ws(self, k, s):
        return self.WS, [f"Authorization: Bearer {s['token']}"]

    def subscribe(self, ws, w):
        ids = [int(v) for v in w.values()]
        for part in chunks(ids, 250):
            ws.send(_pb_subscribe(2, part), opcode=0x2)       # MODE_QUOTE: price, volume, open / high / low, previous close

    def parse(self, msg):
        if isinstance(msg, str) or not msg:
            return []
        out = []
        top = _pb_read(msg)
        for field_no in (3, 2):                                  # quote_tick, ltp_tick (acks and errors carry no price)
            for raw in top.get(field_no, []):
                t = _pb_read(raw)
                i = t.get(1, [0])[0]
                px = t.get(4, [0])[0]
                if not i or not px:
                    continue
                k = {"ltp": px / 100}
                if t.get(5):
                    k["t"] = t[5][0] / 1000
                if field_no == 3:
                    k.update(vol=t.get(6, [0])[0], prev=t.get(15, [0])[0] / 100, open=t.get(16, [0])[0] / 100,
                             high=t.get(17, [0])[0] / 100, low=t.get(18, [0])[0] / 100)
                out.append((str(i), k))
        return out


ALL = {b.id: b for b in (Angel(), Zerodha(), Upstox(), Dhan(), Groww(), Fyers(), Kotak(), FivePaisa(), MStock(), Shoonya(), Flattrade(), Paytm(), Sahi())}
