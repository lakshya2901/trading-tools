"""Live prices: free public data, or the user's OWN broker API (optional). See lab/brokers.py for the brokers.

  free      the default. Public data polled every few seconds (Yahoo Finance charts, NSE's public website).
  <broker>  the user's own API keys at one of the supported brokers. Changes are pushed to the page every 250 ms.

The keys are saved only on this computer, in data/settings.json (the data/ folder is never uploaded to GitHub: see
.gitignore). They are sent to one place only: that broker's own servers. They are never printed, logged, or sent
back to the page. Market data only: this module never places orders."""
import datetime as dt
import json
import os
import secrets
import threading
import time

try:
    import websocket                       # websocket-client (in requirements.txt)
except ImportError:                        # an older install: run install.bat / install.sh again
    websocket = None

from lab import brokers as B
from sm import market as M
from sx import sahi as SH               # the one saved Sahi key (also used by the ⚙ box and Trade Easy Flow)

SETTINGS = M.DATA / "settings.json"
OLD_SECRETS = M.DATA / "secrets.json"       # earlier versions kept the keys here; still read
INDEX_TOKENS = B.INDICES

HUB = {}            # symbol -> {"ltp", "open", "high", "low", "prev", "vol", "t", "seq"}
MIN = {}            # symbol -> {minute_start_epoch: last price in that minute}  (today's 1-minute closes from live ticks)
_MIN_DAY = {"d": None}
STATUS = {"state": "free", "since": None, "ticks": 0, "error": None, "subscribed": 0, "login": None}
_SESSION = {}       # {"broker", "day", "s"}: today's login of the broker in use, in memory
_PENDING = {}       # broker -> (state, time): a login page we opened and are waiting for
_LOCK = threading.Lock()
_SAVE = threading.RLock()
_WAKE = threading.Event()
_CUR = {"feed": None}


# ----------------------------------------------------------------------------- settings (kept on this computer only)
def _read():
    for p in (SETTINGS, OLD_SECRETS):
        try:
            d = json.loads(p.read_text())
            if isinstance(d, dict):
                return d
        except Exception:
            pass
    return {}


def _keys(bid, d=None):
    a = (d if d is not None else _read()).get(bid)
    a = a if isinstance(a, dict) else {}
    k = {f["key"]: str(a.get(f["key"], "")).strip() for f in B.ALL[bid].fields}
    if bid == "sahi":                      # Sahi's key is kept in one place, not in settings.json: here, or the copy in Trade Easy Flow
        cfg = SH._config()[0]
        if cfg:
            k = {"key_id": cfg["keyId"], "secret": cfg["secret"]}
    return k


def saved(bid, d=None):
    return bid in B.ALL and all(_keys(bid, d).values())


_FALLBACK = {"until": 0, "note": None}      # Sahi was refused (a Regular key needs approving each day): Angel One is used meanwhile


def mode():
    d = _read()
    m = d.get("mode")
    if m == "sahi" and _FALLBACK["until"] > time.time() and saved("angel", d):
        return "angel"                                  # saved choice stays Sahi; it is tried again when the hour is up
    if m == "free" or m in B.ALL:
        return m
    return "angel" if saved("angel", d) else "free"


def enabled():
    m = mode()
    return m != "free" and saved(m)


def _write(d):
    SETTINGS.parent.mkdir(parents=True, exist_ok=True)
    tmp = SETTINGS.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)      # readable only by you (no effect on Windows)
    with os.fdopen(fd, "w") as f:
        f.write(json.dumps(d, indent=1))
    os.replace(tmp, SETTINGS)
    if OLD_SECRETS.exists():                 # one place for the keys from now on
        try:
            old = json.loads(OLD_SECRETS.read_text())
            if "angel" in old:
                old.pop("angel")
                if old:
                    OLD_SECRETS.write_text(json.dumps(old, indent=1))
                else:
                    OLD_SECRETS.unlink()
        except Exception:
            pass


def _clean(msg, bid=None):
    """An error sentence with every saved key blotted out, in case a broker repeats one back."""
    msg = str(msg)[:400]
    vals = [v for v in (_keys(bid).values() if bid in B.ALL else []) if len(v) >= 4]
    vals += [str(v) for v in (_SESSION.get("s") or {}).values() if len(str(v)) >= 4]
    for v in vals:
        msg = msg.replace(v, "•••")
    return msg[:200]


# ----------------------------------------------------------------------------- today's login
def _day(b):
    """Daily brokers drop every login early in the morning (6 to 7 a.m.); the others are renewed each calendar day."""
    n = M.now_ist()
    return str((n - dt.timedelta(hours=7)).date() if b.daily or getattr(b, "morning_reset", False) else n.date())


def _session(bid):
    b = B.ALL[bid]
    if _SESSION.get("broker") == bid and _SESSION.get("day") == _day(b):
        return _SESSION["s"]
    x = (_read().get("sessions") or {}).get(bid) or {}
    if b.daily and x.get("day") == _day(b):
        _SESSION.update(broker=bid, day=x["day"], s=x["s"])
        return x["s"]
    return None


def _keep(bid, s):
    """Remember today's login. Only the daily brokers' is written down, so a restart does not ask again."""
    b = B.ALL[bid]
    _SESSION.clear()
    _SESSION.update(broker=bid, day=_day(b), s=s)
    STATUS["login"] = int(time.time())
    if b.daily:
        with _SAVE:
            d = _read()
            d.setdefault("sessions", {})[bid] = {"day": _day(b), "s": s}
            _write(d)


def _drop(bid):
    _SESSION.clear()
    with _SAVE:
        d = _read()
        if (d.get("sessions") or {}).pop(bid, None):
            _write(d)


# ----------------------------------------------------------------------------- what the page may see and do
def public_status():
    """The mode and the feed state. Never a key, not even part of one."""
    d, m = _read(), mode()
    b = B.ALL.get(m)
    return {"mode": m, "name": b.name if b else None, "speed": b.speed if b else None, "daily": bool(b and b.daily), "has_keys": saved(m, d) if b else False,
            "saved": [i for i in B.ALL if saved(i, d)], "state": STATUS["state"], "error": STATUS["error"], "subscribed": STATUS["subscribed"],
            "ticks": STATUS["ticks"], "since": STATUS["since"], "library": websocket is not None,
            "note": _FALLBACK["note"] if _FALLBACK["until"] > time.time() else None}


def cards():
    return [b.card() for b in B.ALL.values()]


def _broker(bid):
    if bid not in B.ALL:
        raise ValueError("Choose a broker first.")
    return B.ALL[bid]


def set_mode(m):
    if m != "free":
        b = _broker(m)
        if not saved(m):
            raise ValueError(f"Save your {b.name} keys first.")
    if m == "sahi":                       # a Sahi key may not be approved today: say so now, and keep the current source
        try:
            SH.ensure_token()
        except ValueError as e:
            raise ValueError(f"Sahi is not connected: {str(e).rstrip('.')}.")
    _FALLBACK["until"] = 0
    with _SAVE:
        d = _read()
        d["mode"] = m
        _write(d)
    restart()


def save_keys(body):
    """Check the keys with a real login first; save them only if the broker accepts them.
    Daily brokers can only be checked on their own login page: there the keys are saved and the page address is returned."""
    bid = body.get("broker") or "angel"
    b = _broker(bid)
    keys = {f["key"]: str(body.get(f["key"], "")).strip() for f in b.fields}
    missing = [f["label"] for f in b.fields if not keys[f["key"]]]
    if missing:
        raise ValueError("Fill in every box: " + ", ".join(missing))
    if b.kind == "ws" and websocket is None:
        raise ValueError("A library is missing. Close the dashboard, run install.bat (Windows) or install.sh (Mac) again, then start it.")
    s = None
    if not b.daily:
        try:
            s = b.login(keys)
        except ValueError as e:
            msg = str(e)
            for v in keys.values():
                msg = msg.replace(v, "•••") if len(v) >= 4 else msg
            raise ValueError(msg)
    if bid == "sahi":                      # one copy of the Sahi key, shared with the ⚙ box; never in settings.json
        SH.save_keys({"keyId": keys["key_id"], "secret": keys["secret"]})
    with _SAVE:
        d = _read()
        if bid != "sahi":
            d[bid] = keys
        (d.get("sessions") or {}).pop(bid, None)
        d["mode"] = bid
        _write(d)
    restart(bid, s)
    return None if s is not None else login_url(bid)


def login_url(bid):
    b = _broker(bid)
    if not b.daily or not saved(bid):
        raise ValueError(f"Save your {b.name} keys first.")
    state = secrets.token_urlsafe(12)
    _PENDING[bid] = (state, time.time())
    return b.login_url(_keys(bid), state)


def finish_login(bid, q):
    """The broker's login page came back with its one-time code (or the user pasted that address)."""
    b = _broker(bid)
    state, t = _PENDING.get(bid, (None, 0))
    if not state or time.time() - t > 900:
        raise ValueError(f"This login was not started from Trade Easy, or it took too long. Press Log in to {b.name} again.")
    if q.get("state") and bid in ("fyers", "paytm") and not secrets.compare_digest(q["state"], state):
        raise ValueError(f"This login does not belong to the one Trade Easy started. Press Log in to {b.name} again.")
    try:
        s = b.exchange(_keys(bid), q)
    except (KeyError, TypeError):
        raise ValueError(f"{b.name} sent an answer Trade Easy does not understand. Press Log in and try again.")
    except ValueError as e:
        raise ValueError(_clean(e, bid))
    _PENDING.pop(bid, None)
    with _SAVE:
        d = _read()
        d["mode"] = bid
        _write(d)
    restart(bid, s)
    return b.name


def forget_keys(bid=None):
    """Delete one broker's keys from this computer (all of them when no broker is named)."""
    with _SAVE:
        d = _read()
        for i in ([bid] if bid in B.ALL else list(B.ALL)):
            if i == "sahi":
                SH.forget()                # the copy saved in Trade Easy Flow, if any, is that app's and stays
            d.pop(i, None)
            (d.get("sessions") or {}).pop(i, None)
            if d.get("mode") == i:
                d["mode"] = "free"
        if d.get("mode") not in B.ALL:
            d["mode"] = "free"
        _write(d)
    restart()


# ----------------------------------------------------------------------------- ticks in
def _store(sym, k):
    """Take one tick. `t` is the exchange's time when the broker sends it; otherwise a price counts as new only
    when something changed, so a closed market never writes fake candles."""
    k = {a: v for a, v in k.items() if v or a == "ltp"}
    if "ltp" in k and not k["ltp"]:
        k.pop("ltp")
    if not k:
        return
    now = time.time()
    with _LOCK:
        _new_day()
        cur = HUB.get(sym)
        timed = "t" in k
        moved = timed or (cur is not None and any(cur.get(a) != k[a] for a in ("ltp", "vol") if a in k and cur.get(a)))
        if cur is not None and not timed and all(cur.get(a) == v for a, v in k.items()):
            return                           # nothing new: do not wake the page
        cur = dict(cur or {})
        cur.update(k)
        if not timed and moved:
            cur["t"] = now
        cur["seq"] = STATUS["ticks"]
        cur.setdefault("ltp", None)          # a previous close can arrive before the first price
        HUB[sym] = cur
        if moved and k.get("ltp") and abs(now - cur.get("t", 0)) < 300:
            ist = M.now_ist()
            if _MIN_DAY["d"] != ist.date():
                MIN.clear(); _MIN_DAY["d"] = ist.date()
            if 555 <= ist.hour * 60 + ist.minute <= 930 and ist.weekday() < 5:
                MIN.setdefault(sym, {})[int(cur["t"]) // 60 * 60] = k["ltp"]
        STATUS["ticks"] += 1


def _open_hours():
    n = M.now_ist()
    return n.weekday() < 5 and 8 * 60 + 55 <= n.hour * 60 + n.minute <= 15 * 60 + 45


class Feed:
    def __init__(self, bid, symbols, log=print):
        self.b, self.keys, self.log = B.ALL[bid], _keys(bid), log
        self.names = self.b.wire(symbols)
        self.wss, self.off, self.got = [], threading.Event(), 0

    def close(self):
        self.off.set()
        for w in list(self.wss):
            try:
                w.close()
            except Exception:
                pass

    def _live(self):
        if STATUS["state"] != "live":
            STATUS.update(state="live", since=int(time.time()), error=None, subscribed=len(self.names))
            self.log(f"live prices: {self.b.name}, {len(self.names)} symbols")

    def run(self, s):
        if self.b.kind != "ws":
            return self._run_rest(s)
        # a broker that caps one connection (Angel One: about 1,000 symbols) gets several, each with its own share
        items, cap = list(self.names.items()), self.b.shard
        parts = [dict(items[i:i + cap]) for i in range(0, len(items), cap)] if cap and len(items) > cap else [self.names]
        try:
            for i, part in enumerate(parts[1:], 2):
                threading.Thread(target=self._extra, args=(s, part, i, len(parts)), daemon=True).start()
            self._run_ws(s, parts[0])
        finally:
            if len(parts) > 1:
                self.close()               # this Feed is replaced on the next round: its other connections go with it

    def _extra(self, s, names, n, total):
        """One more connection for the rest of the symbols. It reconnects on its own and never takes the main one down."""
        wait = 5
        while not self.off.is_set():
            try:
                self._run_ws(s, names, main=False)
            except Exception as e:
                self.log(f"live prices: connection {n} of {total}: {_clean(e, self.b.id)}")
            if self.off.wait(wait):
                return
            wait = min(wait * 2, 120)

    # one live connection, the broker pushes
    def _run_ws(self, s, names, main=True):
        b, back = self.b, {self.b.key(x, v): x for x, v in names.items()}
        fail = [None]
        url, headers = b.ws(self.keys, s)
        hello = getattr(b, "hello", None)
        state = {"in": False}

        def pinger(ws):
            while not self.off.wait(b.ping[0]):
                try:
                    ws.send(b.ping[1])
                except Exception:
                    return

        def on_open(ws):
            if b.on_open(ws, self.keys, s, names):
                state["in"] = True
                self._live()
            if b.ping:
                threading.Thread(target=pinger, args=(ws,), daemon=True).start()

        def on_message(ws, msg):
            if self.off.is_set():
                return
            try:
                if not state["in"] and hello:
                    if hello(msg):
                        state["in"] = True
                        b.subscribe(ws, names)
                        self._live()
                    return
                ticks = b.parse(msg)
            except B.Refused as e:
                fail[0] = e
                ws.close()
                return
            except Exception:
                return                       # one unreadable message never stops the feed
            for name, k in ticks:
                sym = back.get(name)
                if sym:
                    self.got += 1
                    _store(sym, k)

        def on_error(ws, e):
            code = getattr(e, "status_code", None)
            if code in (400, 401, 403) and not fail[0]:
                fail[0] = B.Refused(f"{b.name} did not accept the connection (HTTP {code}). Either today's login has ended, or this account has no live-data plan.")
            elif not fail[0]:
                fail[0] = ValueError(f"Connection to {b.name} lost: {str(e)[:120]}")

        def watchdog(ws):
            seen = self.got
            while not self.off.wait(60):
                if _open_hours() and state["in"] and self.got == seen:
                    self.log(f"live prices: {b.name} sent nothing for a minute, reconnecting")
                    try:
                        ws.close()
                    except Exception:
                        pass
                    return
                seen = self.got

        app = websocket.WebSocketApp(url, header=headers, on_open=on_open, on_message=on_message, on_error=on_error)
        self.wss.append(app)
        threading.Thread(target=watchdog, args=(app,), daemon=True).start()
        try:
            app.run_forever(ping_interval=20, ping_timeout=10)      # websocket pings also catch a dead line
        finally:
            if app in self.wss:
                self.wss.remove(app)
        if self.off.is_set():
            return
        if not main:
            raise fail[0] or ValueError("closed")
        if isinstance(fail[0], B.Refused) or not self.got:
            raise fail[0] or B.Refused(f"{b.name} closed the connection without sending a price.")
        STATUS["state"] = "reconnecting"

    # asked again and again, inside the broker's limits
    def _run_rest(self, s):
        b, memo, misses = self.b, {}, 0
        while not self.off.is_set():
            t0 = time.time()
            try:
                for batch in b.sweep(self.keys, s, self.names, memo):
                    if self.off.is_set():
                        return
                    for sym, k in batch:
                        self.got += 1
                        _store(sym, k)
                    if batch and STATUS["state"] != "live":
                        self._live()
                    if self.off.wait(b.gap):
                        return
                misses = 0
            except B.Refused:
                raise
            except ValueError as e:          # a hiccup: wait a little longer each time, keep the last prices
                misses += 1
                if misses >= 5 or not self.got:
                    raise
                self.off.wait(min(60, 5 * misses))
            rest = b.every - (time.time() - t0)
            self.off.wait(max(0.0, rest) if _open_hours() else 300)        # market closed: look in every 5 minutes


# ----------------------------------------------------------------------------- the loop
if websocket is not None:
    websocket.setdefaulttimeout(30)      # opening a connection never waits forever
def _clear():
    with _LOCK:
        HUB.clear()
        MIN.clear()
    STATUS.update(since=None, subscribed=0, error=None)


def restart(bid=None, s=None):
    """Apply a new choice at once: drop the current connection; the loop picks up the new mode and keys.
    With `s`, the login that was just made is used, so the broker is not asked twice."""
    _SESSION.clear()
    if s is not None:
        _keep(bid, s)
    f = _CUR.get("feed")
    if f:
        f.close()
    _clear()
    STATUS["state"] = "connecting" if enabled() else "free"
    _WAKE.set()


def run(symbols_fn, log=print):
    """Keep the chosen broker's feed up: log in each day, reconnect with growing pauses.
    In the free mode it just waits, so switching on the page takes effect without a restart."""
    wait = 2
    while True:
        _WAKE.clear()
        bid = mode()
        if bid == "free" or not saved(bid):
            if HUB:
                _clear()
            STATUS["state"] = "free"
            _WAKE.wait(5)
            wait = 2
            continue
        b = B.ALL[bid]
        if b.kind == "ws" and websocket is None:
            STATUS["state"] = "library missing"
            _WAKE.wait(5)
            continue
        try:
            s = _session(bid)
            if s is None:
                if b.daily:
                    if STATUS["state"] != "login":
                        why = STATUS["error"]
                        _clear()
                        STATUS.update(state="login", error=why)
                    _WAKE.wait(20)
                    wait = 2
                    continue
                STATUS["state"] = "connecting"
                s = b.login(_keys(bid))
                if mode() != bid:
                    continue
                _keep(bid, s)
            if STATUS["state"] != "reconnecting":
                STATUS["state"] = "connecting"
            f = _CUR["feed"] = Feed(bid, symbols_fn(), log)
            if mode() != bid:                # switched while we were preparing
                continue
            f.run(s)
            wait = 2
        except B.Refused as e:               # do not hammer a broker that says no
            if mode() == bid and not _WAKE.is_set():
                msg = _clean(e, bid)
                STATUS.update(state="error", error=msg)
                log(f"live prices: {msg}")
                _drop(bid)
                wait = max(wait, 60)
                if bid == "sahi" and saved("angel"):         # do not leave the page without live prices: Angel One for an hour
                    _FALLBACK.update(until=time.time() + 3600, note=f"Sahi was refused ({msg}). Angel One is the source for now; Sahi is tried again in an hour.")
                    log("live prices: Sahi refused, using Angel One for the next hour")
                    wait = 1
        except Exception as e:
            if mode() == bid and not _WAKE.is_set():
                msg = _clean(e, bid)
                STATUS.update(state="error", error=msg)
                log(f"live prices: {msg}")
        finally:
            _CUR["feed"] = None
        if _WAKE.wait(wait):
            wait = 2
            continue
        wait = min(wait * 2, 1800)


# ----------------------------------------------------------------------------- prices out
def _new_day():
    """At the first look on a new day, yesterday's ticks and minute closes are dropped (call with _LOCK held).
    Without this a feed that stopped yesterday kept feeding the page yesterday's prices."""
    d = M.now_ist().date()
    if _MIN_DAY["d"] != d:
        HUB.clear(); MIN.clear(); _MIN_DAY["d"] = d


def minute_closes(sym):
    """Today's 1-minute closes for `sym` built from live ticks: {minute_epoch: close}, or {}."""
    with _LOCK:
        _new_day()
        return dict(MIN.get(sym) or {})


def snapshot(since=-1):
    """Ticks changed after sequence number `since` (all of them when since < 0)."""
    with _LOCK:
        _new_day()
        return {s: dict(v) for s, v in HUB.items() if v.get("ltp") and (since < 0 or v.get("seq", 0) > since)}
