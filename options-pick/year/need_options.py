"""Which option contracts pass 2 needs: for every stock-day with signals (signals/*.json), the near-expiry puts (bearish signals) or calls
(bullish) at the 5 strikes around each signal's price (ATM +/- 2 strikes: the dashboard picks the strike whose delta is nearest 0.55,
which sits there), plus the first out-of-the-money strike used for the trade. Writes need_opts.json: [[contract, from, to], ...] where
the window runs from the previous expiry (so yesterday's open interest is there) to the contract's expiry, in 30-day pieces.
Needs GROWW_KEY / GROWW_SECRET (it asks Groww for each stock's list of strikes: cached in gw/meta)."""
import datetime as dt
import glob
import json
import os
import sys
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, '/Users/lbabel/trading/sahi-scripts/scalp')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import groww as G
from fetch_base import windows, expiries, OUT, FIRST

G.GAP = 0.1
HERE = os.path.dirname(os.path.abspath(__file__))
EXP = [e for e in expiries() if e >= '2025-12-22']
ALLEXP = expiries()
WIDTH = 1   # ATM +/- 1 strike: the strike with a delta of 0.4-0.7 is the ATM or the one in the money
UNIVERSE = set(json.load(open(os.path.join(HERE, 'liquid.json'))))   # the most liquid stocks (see universe.py)
# December-series mode: DEC_FROM=2026-11-24 ALL_STOCKS=1 BOTH_TYPES=1 -> every stock, calls and puts, only days from that date, into need_opts_dec.json
DEC_FROM = os.environ.get('DEC_FROM', '')
ALL_STOCKS = os.environ.get('ALL_STOCKS') == '1'
BOTH = os.environ.get('BOTH_TYPES') == '1'
OUTFILE = 'need_opts_dec.json' if DEC_FROM else 'need_opts.json'


def near(day):
    return next((e for e in EXP if e >= day), None)


def code(e):
    return dt.date.fromisoformat(e).strftime('%d%b%y')


def strikes_of(sym, e):
    f = os.path.join(OUT, 'meta', f'contracts_{sym}_{e}.json')
    if os.path.exists(f):
        return json.load(open(f))
    js = G.get('/historical/contracts', exchange='NSE', underlying_symbol=sym, expiry_date=e)
    if js.get('status') != 'SUCCESS':
        return None
    names = (js.get('payload') or {}).get('contracts') or []
    ks = sorted({float(n.rsplit('-', 2)[1]) for n in names if n.endswith(('-CE', '-PE'))})
    json.dump(ks, open(f, 'w'))
    return ks


def main():
    G.login()
    # (symbol, expiry) -> {side: set of price points}
    want = {}
    for f in sorted(glob.glob(os.path.join(HERE, 'signals', '*.json'))):
        s = json.load(open(f))
        e = near(s['day'])
        if not e or s['day'] < (DEC_FROM or '0'):
            continue
        for rec in s['rec']:
            _, sym, side, ltp, np_ = rec[0], rec[1], rec[2], rec[3], rec[7]
            if sym not in UNIVERSE and not ALL_STOCKS:
                continue
            if not BOTH and side == 1 and not (np_ is not None and np_ > 0):
                continue   # calls are only traded while Nifty is above yesterday's close (list A2): no need for the rest
            for sd in ((1, -1) if BOTH else (side,)):   # BOTH: the call chain decides 'purple' for a bullish stock, the put is what is bought
                want.setdefault((sym, e), {}).setdefault(sd, {}).setdefault(ltp, set()).add(s['day'])
    print(f'{len(want)} (stock, expiry) pairs with signals', flush=True)
    pairs = sorted(want)
    with ThreadPoolExecutor(8) as ex:
        ks = dict(zip(pairs, ex.map(lambda p: strikes_of(*p), pairs)))
    jobs, n = {}, {'CE': 0, 'PE': 0}
    for (sym, e), by in want.items():
        strikes = ks.get((sym, e))
        if not strikes:
            continue
        for side, prices in by.items():
            typ = 'CE' if side == 1 else 'PE'
            use = {}
            for px, dset in prices.items():
                ai = min(range(len(strikes)), key=lambda i: abs(strikes[i] - px))
                for k in strikes[max(0, ai - WIDTH):ai + WIDTH + 1]:
                    use.setdefault(k, set()).update(dset)
                oi = next((i for i, k in enumerate(strikes) if (k > px if side == 1 else False)), None)
                if side == -1:
                    oi = max((i for i, k in enumerate(strikes) if k < px), default=None)
                if oi is not None:
                    use.setdefault(strikes[oi], set()).update(dset)
            for k, dset in use.items():
                jobs[(sym, e, k, typ)] = (min(dset), max(dset))
                n[typ] += 1
    prev = {e: (ALLEXP[ALLEXP.index(e) - 1] if ALLEXP.index(e) > 0 else e) for e in EXP}
    out = []
    for (sym, e, k, typ), (d0, d1) in jobs.items():
        # from five days before its first use (yesterday's open interest is in there) to its last use
        start = max(dt.date.fromisoformat(d0) - dt.timedelta(days=5), dt.date.fromisoformat(prev[e]), FIRST)
        for a, b in windows(start, dt.date.fromisoformat(d1)):
            out.append([f'NSE-{sym}-{code(e)}-{k:g}-{typ}', str(a), str(b)])
    json.dump(out, open(os.path.join(HERE, OUTFILE), 'w'))
    print(f'{len(jobs)} contracts ({n["CE"]} calls, {n["PE"]} puts) -> {len(out)} requests', flush=True)


if __name__ == '__main__':
    main()
