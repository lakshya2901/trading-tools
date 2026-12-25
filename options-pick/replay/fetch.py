"""Groww historical data for the Dec 24 replay. Credentials only from the environment (GROWW_KEY, GROWW_SECRET); only market data
is cached (./gw/). Modes:
  python fetch.py futures            near (29 Dec) and next (25 Jan) month futures, 1-minute with OI, Dec 23-24, every F&O stock
  python fetch.py options need.json  the option contracts listed in need.json ({sym: {expiry: [strikes]}}), 1-minute with OI"""
import json, os, sys
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(0, '/Users/lbabel/trading/sahi-scripts/scalp')
import groww as G

G.GAP = 0.12
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'gw')
os.makedirs(OUT, exist_ok=True)
EXP = {'2026-12-29': '29Dec26', '2027-01-25': '25Jan27'}
FNO = json.load(open('/Users/lbabel/trading/tredye-noti/src/market/fno-sectors.json'))


def one(sym):
    f = os.path.join(OUT, sym.replace('/', '_') + '.json')
    if os.path.exists(f):
        return 'cached'
    c, js = G.candles(sym, 'FNO', '2026-12-23 09:15:00', '2026-12-24 15:30:00')
    json.dump(c, open(f, 'w'))
    return len(c)


def run(symbols):
    G.login()
    with ThreadPoolExecutor(4) as ex:
        res = list(ex.map(one, symbols))
    empty = [s for s, r in zip(symbols, res) if r == 0]
    print(f'{len(symbols)} contracts; {sum(1 for r in res if r == "cached")} were cached; {len(empty)} empty' + (f' (e.g. {empty[:5]})' if empty else ''))


if sys.argv[1] == 'futures':
    run([f'NSE-{s}-{code}-FUT' for s in FNO for code in EXP.values()])
elif sys.argv[1] == 'options':
    need = json.load(open(sys.argv[2]))
    syms = [f'NSE-{s}-{EXP[e]}-{("%g" % k)}-{t}' for s, by in need.items() for e, ks in by.items() for k in ks for t in ('CE', 'PE')]
    run(syms)
