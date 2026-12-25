"""Sahi for Trade Easy: the address of a stock on Sahi's web terminal, and an optional API key kept on this computer.

The terminal opens a stock at web.sahi.com/trade?instrument_id=<id> and its option chain at /options_seller?instrument_id=<id>.
The ids are in Sahi's public instrument file (no login), so the "open in Sahi" links need no API key. A key saved here is only
checked against Sahi's token endpoint; it is stored owner-only in data/sahi-config.json (git-ignored) and never sent to the browser.
If no key is saved here, the one saved in Trade Easy Flow is used for the status, so it is only entered once.
"""
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from . import market as M

CONFIG = M.DATA / "sahi-config.json"
SHARED = Path(__file__).resolve().parents[2] / "tredye-noti" / "data" / "sahi-config.json"   # the Order Block app's copy, read only
MAP_FILE = M.DATA / "sahi-instruments.json"
CSV_URL = "https://assets.sahi.com/external/instruments.csv"
TOKEN_URL = "https://apis.sahi.com/api/v1/apikeys/token"
MAP_MAX_AGE = 20 * 3600
_LOCK = threading.Lock()
_D = {"ids": None, "idx": {}, "meta": {"count": 0, "fetched_at": None, "error": None}, "token": None, "last": None}


# ───────────────────────── instrument ids ─────────────────────────

def _split(line):
    """One CSV line; company names can be quoted and contain commas."""
    if '"' not in line:
        return line.split(",")
    out, cur, q, i = [], [], False, 0
    while i < len(line):
        ch = line[i]
        if q:
            if ch == '"' and line[i + 1:i + 2] == '"':
                cur.append('"')
                i += 1
            elif ch == '"':
                q = False
            else:
                cur.append(ch)
        elif ch == '"':
            q = True
        elif ch == ",":
            out.append("".join(cur))
            cur = []
        else:
            cur.append(ch)
        i += 1
    out.append("".join(cur))
    return out


def parse_instruments(text):
    """NSE cash stocks only (exchange NSE, segment NSE, series EQ): {symbol: id}. Columns are read by name, as Sahi asks."""
    lines = text.splitlines()
    head = [h.strip() for h in _split(lines[0])] if lines else []
    col = {h: i for i, h in enumerate(head)}
    for need in ("id", "symbol", "series", "exchange", "segment"):
        if need not in col:
            raise ValueError(f'instrument file has no "{need}" column')
    out = {}
    for ln in lines[1:]:
        if ",NSE,NSE," not in ln:
            continue
        f = _split(ln)
        if len(f) <= max(col.values()) or f[col["exchange"]] != "NSE" or f[col["segment"]] != "NSE" or f[col["series"]] != "EQ":
            continue
        sym = f[col["symbol"]].strip().upper()
        try:
            i = int(f[col["id"]])
        except ValueError:
            continue
        if sym and i > 0:
            out[sym] = i
    return out


INDEX_NAMES = {"NIFTY": ("NSE", "Nifty 50"), "BANKNIFTY": ("NSE", "Nifty Bank"), "FINNIFTY": ("NSE", "Nifty Fin Service"),
               "MIDCPNIFTY": ("NSE", "NIFTY MID SELECT"), "SENSEX": ("BSE", "Sensex")}


def parse_indices(text):
    """{NIFTY: id, BANKNIFTY: id, ...} for the five indices Trade Easy shows."""
    lines = text.splitlines()
    head = [h.strip() for h in _split(lines[0])] if lines else []
    col = {h: i for i, h in enumerate(head)}
    want = {v: k for k, v in INDEX_NAMES.items()}
    out = {}
    for ln in lines[1:]:
        if ",IDX," not in ln:
            continue
        f = _split(ln)
        if len(f) <= max(col.values()) or f[col["instrument_type"]] != "IDX":
            continue
        k = want.get((f[col["exchange"]], f[col["company_name"]].strip()))
        if k and k not in out:
            try:
                out[k] = int(f[col["id"]])
            except ValueError:
                pass
    return out


def _load_cache():
    try:
        d = json.loads(MAP_FILE.read_text())
        _D["ids"] = d["map"]
        _D["idx"] = d.get("idx") or {}
        _D["meta"] = {"count": len(d["map"]), "fetched_at": d.get("fetched_at"), "error": None}
        return d.get("fetched_ts", 0)
    except (OSError, ValueError, KeyError):
        return 0


def refresh(force=False):
    with _LOCK:
        ts = _load_cache() if _D["ids"] is None else _D.get("ts", 0)
        if not force and _D["ids"] and time.time() - ts < MAP_MAX_AGE:
            return
    try:
        text = M.get(CSV_URL, 90).decode("utf-8", "replace")
        ids = parse_instruments(text)
        idx = parse_indices(text)
        if len(ids) < 500:                       # a truncated download must not replace a good map
            raise ValueError(f"only {len(ids)} NSE stocks in the file")
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        with _LOCK:
            _D["ids"] = ids
            _D["idx"] = idx
            _D["ts"] = time.time()
            _D["meta"] = {"count": len(ids), "fetched_at": now, "error": None}
            tmp = MAP_FILE.with_suffix(".tmp")
            tmp.write_text(json.dumps({"fetched_at": now, "fetched_ts": time.time(), "map": ids, "idx": idx}, separators=(",", ":")))
            tmp.replace(MAP_FILE)
    except Exception as e:
        with _LOCK:
            _D["meta"] = {**_D["meta"], "error": f"Could not refresh Sahi's instrument list: {str(e)[:100]}"}


def run(log=print):
    """Background: keep the id list fresh (the file is rebuilt daily; ids are stable, so a day-old list is fine)."""
    while True:
        try:
            refresh()
        except Exception as e:
            log(f"sahi: {e}")
        time.sleep(6 * 3600)


def links(sym):
    sym = (sym or "").upper().strip()
    if not re.fullmatch(r"[A-Z0-9&.-]{1,20}", sym):
        return {"sym": sym, "found": False}
    with _LOCK:
        if _D["ids"] is None:
            _load_cache()
        i = (_D["ids"] or {}).get(sym)
    if not i:
        return {"sym": sym, "found": False}
    return {"sym": sym, "found": True, "id": i, "stock": f"https://web.sahi.com/trade?instrument_id={i}",
            "options": f"https://web.sahi.com/options_seller?instrument_id={i}"}


def id_map():
    """{symbol: Sahi id} for every NSE stock, and the five indices under their usual names (NIFTY, BANKNIFTY, ...)."""
    with _LOCK:
        if _D["ids"] is None:
            _load_cache()
        return {**(_D["ids"] or {}), **(_D["idx"] or {})}


# ───────────────────────── API key ─────────────────────────

def _read(path):
    try:
        d = json.loads(path.read_text())
        if d.get("keyId") and d.get("secret"):
            return d
    except (OSError, ValueError):
        pass
    return None


def _config():
    """(config, where it came from): the key saved here, else the one saved in Trade Easy Flow."""
    d = _read(CONFIG)
    if d:
        return d, "here"
    d = _read(SHARED)
    return (d, "flow") if d else (None, None)


def _clean(v, label, prefix):
    s = str(v if v is not None else "").strip()
    if not s:
        raise ValueError(f"{label} is required.")
    if re.search(r"\s", s) or len(s) > 300:
        raise ValueError(f"{label} must be a single line with no spaces.")
    if len(s) < 8:
        raise ValueError(f"{label} looks too short. Copy it again from the Sahi API Dashboard.")
    if not s.startswith(prefix):
        raise ValueError(f'{label} should start with "{prefix}". Copy it again from the Sahi API Dashboard.')
    return s


def save_keys(body):
    key = _clean(body.get("keyId"), "Key id", "pk_")
    sec = _clean(body.get("secret"), "Secret", "sahi_sk_")
    M.DATA.mkdir(exist_ok=True)
    tmp = CONFIG.with_suffix(f".{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({"keyId": key, "secret": sec, "savedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}, f)
    os.chmod(tmp, 0o600)
    tmp.replace(CONFIG)
    with _LOCK:
        _D["token"] = None
        _D["last"] = None


def forget():
    try:
        CONFIG.unlink()
    except OSError:
        pass
    with _LOCK:
        _D["token"] = None
        _D["last"] = None


_MINT = threading.Lock()


def _mint(cfg=None):
    """Ask Sahi for a Bearer token (valid until 06:00 IST; a key may mint 100 a day). Returns (ok, result-or-error text).
    `cfg` ({keyId, secret}) checks keys that are not saved yet; otherwise the saved key is used."""
    cfg = cfg or _config()[0]
    if not cfg:
        return False, "No Sahi API key saved yet."
    req = urllib.request.Request(TOKEN_URL, data=json.dumps({"key_id": cfg["keyId"], "secret": cfg["secret"]}).encode(),
                                 headers={"Content-Type": "application/json", "User-Agent": "Mozilla/5.0"}, method="POST")
    try:
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                code, body = r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            code = e.code
            try:
                body = json.loads(e.read() or b"{}")
            except ValueError:
                body = {}
    except Exception as e:
        return False, f"Could not reach Sahi: {str(e)[:80]}"
    if code != 200 or not body.get("access_token"):
        err = body.get("message") or f"Sahi answered HTTP {code}"
        if code == 401:
            err = "Sahi did not recognise this key id and secret. Check both and save again."
        elif code == 429:
            err = f"Sahi is rate-limiting this key ({body.get('message') or 'too many token requests'}). Try again later."
        elif code == 403:
            err = err.rstrip(".") + ". A Regular key must be approved in the Sahi API Dashboard each trading day."
        return False, err
    try:
        exp = datetime.fromisoformat(str(body.get("expires_at", "")).replace("Z", "+00:00")).timestamp()
    except ValueError:
        exp = time.time() + 3600
    return True, {"value": body["access_token"], "exp": exp, "expires_at": body.get("expires_at"), "scopes": str(body.get("scope") or "").split()}


def ensure_token():
    """A live token, minted if needed (one mint at a time, a live one reused). Raises ValueError with Sahi's reason."""
    with _MINT:
        t = _D["token"]
        if t and t["exp"] - time.time() > 60:
            _D["last"] = {"ok": True}
            return t
        ok, r = _mint()
        if not ok:
            _D["last"] = {"ok": False, "error": r}
            raise ValueError(r)
        _D["token"] = r
        _D["last"] = {"ok": True}
        return r


def invalidate_token():
    _D["token"] = None


def test():
    """The same, for the dialog's button: a result instead of an exception."""
    if not _config()[0]:
        return {"ok": False, "error": "No Sahi API key saved yet."}
    had = _D["token"] and _D["token"]["exp"] - time.time() > 60
    try:
        t = ensure_token()
    except ValueError as e:
        return {"ok": False, "error": str(e)}
    return {"ok": True, "expires_at": t["expires_at"], "scopes": t["scopes"], **({"reused": True} if had else {})}


def status():
    """Safe for the browser: never the secret or the token."""
    cfg, src = _config()
    t = _D["token"]
    live = bool(t and t["exp"] > time.time())
    kid = cfg["keyId"] if cfg else None
    return {"configured": bool(cfg), "source": src, "key_id": (kid[:6] + "…" + kid[-4:]) if kid and len(kid) > 10 else kid,
            "connected": live, "expires_at": t["expires_at"] if live else None, "scopes": t["scopes"] if live else [],
            "last": _D["last"], "instruments": _D["meta"]}
