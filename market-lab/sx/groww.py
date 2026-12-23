"""The address of a stock's page on Groww, for "open in Groww" links.

Groww names its pages by company (groww.in/stocks/larsen-toubro-ltd), not by symbol, so the name is looked up once with Groww's
public search and kept in data/groww-pages.json. The F&O list Trade Easy Flow already resolved is used as a starting point.
A symbol Groww does not know is remembered as missing for a day, so it is not asked about again on every click.
"""
import json
import re
import threading
import time
import urllib.parse
from pathlib import Path

from . import market as M

FILE = M.DATA / "groww-pages.json"
SEED = Path(__file__).resolve().parents[2] / "tredye-noti" / "src" / "market" / "groww-pages.json"
SEARCH = "https://groww.in/v1/api/search/v1/entity?app=false&entity_type=stocks&page=0&q={}&size=8"
MISS_TTL = 86400
_LOCK = threading.Lock()
_D = {"pages": None, "miss": {}}


def _load():
    if _D["pages"] is not None:
        return _D["pages"]
    pages = {}
    for f in (SEED, FILE):                       # our own file wins over the seed
        try:
            pages.update(json.loads(f.read_text()))
        except (OSError, ValueError):
            pass
    _D["pages"] = pages
    return pages


def _save():
    tmp = FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(_D["pages"], separators=(",", ":")))
    tmp.replace(FILE)


def _search(query, sym):
    try:
        rows = (M.get_json(SEARCH.format(urllib.parse.quote(query)), 12) or {}).get("content") or []
    except Exception:
        return None
    hit = next((r for r in rows if str(r.get("nse_scrip_code") or "").upper() == sym and r.get("search_id")), None)
    return hit["search_id"] if hit else None


def page(sym, name=None):
    """Groww's page name for an NSE symbol, or None."""
    sym = (sym or "").upper().strip()
    if not sym or not re.fullmatch(r"[A-Z0-9&.-]{1,20}", sym):
        return None
    with _LOCK:
        pages = _load()
        if sym in pages:
            return pages[sym]
        if time.time() - _D["miss"].get(sym, 0) < MISS_TTL:
            return None
    slug = _search(sym, sym) or (_search(name, sym) if name else None)       # a short symbol (LT) may need the company's name
    with _LOCK:
        if slug:
            _D["pages"][sym] = slug
            _save()
        else:
            _D["miss"][sym] = time.time()
    return slug


def links(sym, name=None):
    slug = page(sym, name)
    if not slug:
        return {"sym": sym, "found": False}
    return {"sym": sym, "found": True, "stock": f"https://groww.in/stocks/{slug}", "options": f"https://groww.in/options/{slug}"}
