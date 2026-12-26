"""Groww 1-minute history for the year Dec 24 2025 - Dec 24 2026 (credentials only from GROWW_KEY / GROWW_SECRET in the environment).
  stocks    every F&O stock, cash segment, in 30-day windows (Groww's limit for 1-minute candles)
  nifty     the NIFTY index
  futures   every monthly stock future (with open interest), over the two months it is the near / next contract
Only successful answers are cached (./gw/); a failed request is retried on the next run, never saved as 'empty'."""
import json
import os
import sys
import threading
import datetime as dt
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, '/Users/lbabel/trading/sahi-scripts/scalp')
import groww as G

G.GAP = 0.1
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'gw')
for d in ('stk', 'fut', 'opt', 'meta'):
    os.makedirs(os.path.join(OUT, d), exist_ok=True)
FNO = json.load(open('/Users/lbabel/trading/tredye-noti/src/market/fno-sectors.json'))
FIRST, LAST = dt.date(2025, 12, 22), dt.date(2026, 12, 24)
_fail = []
_lock = threading.Lock()


def windows(a, b, days=30):
    out, s = [], a
    while s <= b:
        e = min(s + dt.timedelta(days=days - 1), b)
        out.append((s, e))
        s = e + dt.timedelta(days=1)
    return out


def get(path_, sym, seg, a, b):
    f = os.path.join(OUT, path_, f'{sym}__{a}.json')
    if os.path.exists(f):
        return 'cached'
    c, js = G.candles(sym, seg, f'{a} 09:15:00', f'{b} 15:30:00')
    if js.get('status') != 'SUCCESS':
        with _lock:
            _fail.append((sym, str(a), str(js)[:80]))
        return 'failed'
    json.dump(c, open(f, 'w'))
    return len(c)


def run(jobs, label):
    with ThreadPoolExecutor(10) as ex:
        res = list(ex.map(lambda j: get(*j), jobs))
    print(f'{label}: {len(jobs)} requests, {sum(1 for r in res if r == "cached")} cached, {sum(1 for r in res if r == "failed")} failed, '
          f'{sum(1 for r in res if r == 0)} empty', flush=True)


def expiries():
    f = os.path.join(OUT, 'meta', 'expiries.json')
    if os.path.exists(f):
        return json.load(open(f))
    ex = []
    for y in ('2025', '2026'):
        js = G.get('/historical/expiries', exchange='NSE', underlying_symbol='RELIANCE', year=y)
        ex += (js.get('payload') or {}).get('expiries') or []
    ex = sorted(set(ex))
    json.dump(ex, open(f, 'w'))
    return ex


if __name__ == '__main__':
    G.login()
    what = sys.argv[1:] or ['nifty', 'stocks', 'futures']
    ex = [e for e in expiries() if e >= '2025-12-22']
    print('expiries:', ex, flush=True)
    if 'nifty' in what:
        run([('stk', 'NSE-NIFTY', 'CASH', a, b) for a, b in windows(FIRST, LAST)], 'nifty')
    if 'stocks' in what:
        run([('stk', f'NSE-{s}', 'CASH', a, b) for s in FNO for a, b in windows(FIRST, LAST)], 'stocks')
    if 'futures' in what:
        jobs = []
        exd = [dt.date.fromisoformat(e) for e in ex]
        for k, e in enumerate(exd):
            start = max(FIRST, exd[k - 2] if k >= 2 else FIRST)
            code = e.strftime('%d%b%y')
            for s in FNO:
                for a, b in windows(start, min(e, LAST)):
                    jobs.append(('fut', f'NSE-{s}-{code}-FUT', 'FNO', a, b))
        run(jobs, 'futures')
    if _fail:
        print('failed examples:', _fail[:5])
