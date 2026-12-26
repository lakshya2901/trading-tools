"""The most option-liquid stocks, by average daily turnover (price x volume) over the year, from the day files. liquid.json = top N."""
import glob, json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
N = int(sys.argv[1]) if len(sys.argv) > 1 else 80
tot, n = {}, {}
files = sorted(glob.glob(os.path.join(HERE, 'days', '2*.json')))
for f in files[::3]:                      # every third day is plenty for a ranking
    d = json.load(open(f))
    for s, v in d['stocks'].items():
        t = sum((c or 0) * (q or 0) for c, q in zip(v['c'], v['v']))
        tot[s] = tot.get(s, 0) + t
        n[s] = n.get(s, 0) + 1
avg = {s: tot[s] / n[s] for s in tot if n[s] >= 20}
top = sorted(avg, key=avg.get, reverse=True)[:N]
json.dump(top, open(os.path.join(HERE, 'liquid.json'), 'w'))
print(len(top), 'stocks; turnover of the first / last: Rs %.0f cr / Rs %.0f cr a day' % (avg[top[0]] / 1e7, avg[top[-1]] / 1e7))
print(', '.join(top[:20]), '...')
