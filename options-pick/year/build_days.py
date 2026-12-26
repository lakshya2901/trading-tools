"""One compact file per trading day (days/<date>.json) from the cached Groww windows:
   nifty   closes by minute + previous close
   stocks  o / h / l / c / v by minute (0 = 09:15 ... 374 = 15:29), null where nothing traded; previous close
   fut     near + next month stock-future open interest by minute (forward-filled) and each one's previous-day last OI
Streams stock by stock into per-day shards first, so the year never sits in memory at once."""
import datetime as dt
import glob
import json
import os
import sys
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
GW = os.path.join(HERE, 'gw')
OUT = os.path.join(HERE, 'days')
TMP = os.path.join(HERE, 'days_tmp')
for d in (OUT, TMP):
    os.makedirs(d, exist_ok=True)
FNO = json.load(open('/Users/lbabel/trading/tredye-noti/src/market/fno-sectors.json'))
EXP = [e for e in json.load(open(os.path.join(GW, 'meta', 'expiries.json'))) if e >= '2025-12-22']
FIRST, LAST = '2025-12-24', '2026-12-24'


def minute_of(ts):
    return int(ts[11:13]) * 60 + int(ts[14:16]) - 555


def by_day(rows, fields):
    """rows [[iso, o, h, l, c, v, oi], ...] -> {day: {field: [375 values or None]}}"""
    days = defaultdict(lambda: {f: [None] * 375 for f in fields})
    idx = {'o': 1, 'h': 2, 'l': 3, 'c': 4, 'v': 5, 'oi': 6}
    for r in rows:
        m = minute_of(r[0])
        if 0 <= m < 375:
            d = days[r[0][:10]]
            for f in fields:
                d[f][m] = r[idx[f]]
    return days


def load(kind, sym):
    rows = []
    for f in sorted(glob.glob(os.path.join(GW, kind, f'{sym}__*.json'))):
        rows += json.load(open(f))
    rows.sort(key=lambda r: r[0])
    return rows


def ffill(a):
    last = None
    out = []
    for x in a:
        last = x if x is not None else last
        out.append(last)
    return out


def shard(day, key, payload):
    with open(os.path.join(TMP, f'{day}.jsonl'), 'a') as f:
        f.write(json.dumps({'k': key, 'v': payload}, separators=(',', ':')) + '\n')


def main():
    for f in glob.glob(os.path.join(TMP, '*.jsonl')):
        os.remove(f)
    nifty = by_day(load('stk', 'NSE-NIFTY'), ['c'])
    only = sys.argv[1] if len(sys.argv) > 1 else ''   # e.g. 2025-12: build just those days (a quick test)
    days = sorted(d for d, v in nifty.items() if FIRST <= d <= LAST and d.startswith(only) and sum(1 for x in v['c'] if x is not None) >= 300)
    allnifty = sorted(nifty)
    if not days:
        raise SystemExit('no days')
    prev_of = {d: allnifty[allnifty.index(d) - 1] for d in days if allnifty.index(d) > 0}
    print(f'{len(days)} trading days, {days[0]} .. {days[-1]}', flush=True)
    for d in days:
        p = prev_of[d]
        pc = [x for x in nifty[p]['c'] if x is not None]
        shard(d, 'nifty', {'c': ffill(nifty[d]['c']), 'prev': pc[-1] if pc else None})
    exd = [dt.date.fromisoformat(e) for e in EXP]
    codes = [e.strftime('%d%b%y') for e in exd]
    for n, sym in enumerate(FNO, 1):
        rows = load('stk', f'NSE-{sym}')
        if not rows:
            continue
        sd = by_day(rows, ['o', 'h', 'l', 'c', 'v'])
        fut = {}
        for code in codes:
            fr = load('fut', f'NSE-{sym}-{code}-FUT')
            if fr:
                fut[code] = {d: ffill(v['oi']) for d, v in by_day(fr, ['oi']).items()}
        sorted_days = sorted(sd)
        for d in days:
            v = sd.get(d)
            if not v or sum(1 for x in v['c'] if x is not None) < 300:
                continue
            i = sorted_days.index(d)
            pv = [x for x in sd[sorted_days[i - 1]]['c'] if x is not None] if i > 0 else []
            if not pv:
                continue
            payload = {'o': v['o'], 'h': v['h'], 'l': v['l'], 'c': v['c'], 'v': v['v'], 'prev': pv[-1]}
            # near / next contract for this day: the first expiry on or after the day, and the one after it
            k = next((j for j, e in enumerate(EXP) if e >= d), None)
            fo = {}
            for role, j in (('n', k), ('x', None if k is None else k + 1)):
                if j is None or j >= len(codes):
                    continue
                series = fut.get(codes[j], {})
                today = series.get(d)
                pdays = [x for x in sorted(series) if x < d]
                last = [x for x in series[pdays[-1]] if x is not None] if pdays else []
                if today and last and any(x is not None for x in today):
                    fo[role] = {'oi': today, 'prev': last[-1], 'code': codes[j]}
            if fo:
                payload['fut'] = fo
            shard(d, sym, payload)
        if n % 20 == 0:
            print(f'{n}/{len(FNO)} stocks', flush=True)
    for d in days:
        out = {'day': d, 'prevDay': prev_of[d], 'stocks': {}}
        for line in open(os.path.join(TMP, f'{d}.jsonl')):
            r = json.loads(line)
            if r['k'] == 'nifty':
                out['nifty'] = r['v']
            else:
                out['stocks'][r['k']] = r['v']
        json.dump(out, open(os.path.join(OUT, f'{d}.json'), 'w'), separators=(',', ':'))
        os.remove(os.path.join(TMP, f'{d}.jsonl'))
    if not only:
        json.dump(days, open(os.path.join(OUT, '_days.json'), 'w'))
    print('written', len(days), 'day files', flush=True)


if __name__ == '__main__':
    main()
