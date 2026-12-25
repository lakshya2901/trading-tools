"""The address of a stock's page on Angel One, for "open in Angel One" links.

Angel One names its public pages after the company, not the symbol (angelone.in/stocks/state-bank-of-india), and the pattern is not
fully regular (Mahindra & Mahindra is mahindra-mahindra-ltd). So for each stock a few likely names are tried and one is kept only when
the page exists AND says it is that stock: the text of a real page contains "(SYMBOL)" many times ("Reliance Industries Ltd (RELIANCE)").
The answer is remembered in data/angel-pages.json; a stock that has no page is remembered as missing for a day.

The option chain lives beside it: angelone.in/futures-and-options/<name>-option-chain.

  python -m sx.angelpage seed      # resolve the F&O list and write Trade Easy Flow's copy (tredye-noti/src/market/angel-pages.json)
"""
import html
import json
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from . import market as M

FILE = M.DATA / "angel-pages.json"
FLOW = Path(__file__).resolve().parents[2] / "tredye-noti" / "src" / "market"
PAGE = "https://www.angelone.in/stocks/{}"
CHAIN = "https://www.angelone.in/futures-and-options/{}-option-chain"
MISS_TTL = 86400
_LOCK = threading.Lock()
_D = {"pages": None, "miss": {}}


def _slug(text):
    s = html.unescape(str(text or "")).lower().replace("&", " ")
    return re.sub(r"[^a-z0-9]+", "-", s).strip("-")


def candidates(sym, name=None, groww=None):
    """Likely page names, most likely first."""
    out = []

    def add(s):
        if s and s not in out:
            out.append(s)

    n = html.unescape(str(name or "")).strip()
    core = re.sub(r"[\s,.]*\b(limited|ltd)\b[\s.]*$", "", n, flags=re.I).strip(" ,.")
    if core:
        add(_slug(core + " ltd"))
        add(_slug(core))
        if "&" in core:
            add(_slug(core.replace("&", " and ") + " ltd"))
        if re.match(r"(?i)the ", core):
            add(_slug(core[4:] + " ltd"))
    for base in list(out):                                             # Angel One also leaves out "and" (like "&")
        if "-and-" in base:
            add(base.replace("-and-", "-"))
    for a, b in (("company", "co"), ("corporation", "corp")):          # Angel One abbreviates some words (Indian Hotels Co Ltd)
        for base in list(out):
            if f"-{a}-" in f"-{base}-" or base.endswith(f"-{a}"):
                add(re.sub(rf"(^|-){a}(-|$)", rf"\1{b}\2", base))
    if groww and not re.search(r"-\d{8,}$", groww):          # a Groww name with a numeric tail is Groww's own id, not a company name
        add(groww)
    add(_slug(sym))
    return out


def _fetch(url):
    req = urllib.request.Request(url, headers=M.UA)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, ""
    except Exception:
        return 0, ""


def _is_page_of(sym, text):
    return html.unescape(text).count(f"({sym})") >= 3


def _load():
    if _D["pages"] is not None:
        return _D["pages"]
    pages = {}
    for f in (FLOW / "angel-pages.json", FILE):             # our own file wins over the seed from Trade Easy Flow
        try:
            pages.update(json.loads(f.read_text()))
        except (OSError, ValueError):
            pass
    _D["pages"] = pages
    return pages


def _save():
    tmp = FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(_D["pages"], separators=(",", ":"), sort_keys=True))
    tmp.replace(FILE)


def page(sym, name=None, groww=None):
    """Angel One's page name for an NSE symbol, or None. Slow the first time (a few page loads), instant after."""
    sym = (sym or "").upper().strip()
    if not sym or not re.fullmatch(r"[A-Z0-9&.-]{1,20}", sym):
        return None
    with _LOCK:
        pages = _load()
        if sym in pages:
            return pages[sym]
        if time.time() - _D["miss"].get(sym, 0) < MISS_TTL:
            return None
    found, unreachable = None, False
    for c in candidates(sym, name, groww):
        code, text = _fetch(PAGE.format(c))
        if code == 200 and _is_page_of(sym, text):
            found = c
            break
        if code == 0:
            unreachable = True                              # no connection: not the same as "no such page"
        time.sleep(0.15)
    with _LOCK:
        if found:
            _D["pages"][sym] = found
            _save()
        elif not unreachable:
            _D["miss"][sym] = time.time()
    return found


def links(sym, name=None, groww=None):
    slug = page(sym, name, groww)
    if not slug:
        return {"sym": sym, "found": False}
    return {"sym": sym, "found": True, "stock": PAGE.format(slug), "options": CHAIN.format(slug)}


def seed(log=print):
    """Resolve every F&O stock and write the copy Trade Easy Flow ships with."""
    fno = json.loads((FLOW / "fno-sectors.json").read_text())
    try:
        groww = json.loads((FLOW / "groww-pages.json").read_text())
    except (OSError, ValueError):
        groww = {}
    out, bad = {}, []
    for i, (sym, v) in enumerate(sorted(fno.items()), 1):
        s = page(sym, v.get("name"), groww.get(sym))
        if s:
            out[sym] = s
        else:
            bad.append(sym)
        if i % 40 == 0:
            log(f"  {i}/{len(fno)} resolved, {len(bad)} without a page so far")
    (FLOW / "angel-pages.json").write_text(json.dumps(out, indent=0, sort_keys=True))
    log(f"{len(out)} of {len(fno)} F&O stocks have an Angel One page" + (f"; none found for: {', '.join(bad)}" if bad else ""))
    return out, bad


if __name__ == "__main__":
    if sys.argv[1:] == ["seed"]:
        seed()
    else:
        print(__doc__)
