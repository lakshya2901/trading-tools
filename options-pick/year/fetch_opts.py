"""Download the option contracts listed in need_opts.json (resumable: finished ones are cached; a failed one is retried next run)."""
import json, os, sys
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fetch_base as F
G = F.G
G.login()
jobs = json.load(open(os.path.join(F.HERE, os.environ.get('NEED', 'need_opts.json'))))
# most liquid stock first, a stock's contracts together: stopping at any point leaves the top N stocks complete
rank = {s: i for i, s in enumerate(json.load(open(os.path.join(F.HERE, 'liquid.json'))))}
for s in F.FNO:
    rank.setdefault(s, 999)
syms = sorted(rank, key=len, reverse=True)
def stock_of(name):
    return next(s for s in syms if name.startswith(f'NSE-{s}-'))
jobs.sort(key=lambda j: (rank[stock_of(j[0])], j[0], j[1]))
threads = int(os.environ.get('THREADS', '20'))
done = [0]
def one(j):
    r = F.get('opt', j[0], 'FNO', j[1], j[2])
    done[0] += 1
    if done[0] % 1000 == 0:
        print(f'{done[0]}/{len(jobs)} requests, {len(F._fail)} failed so far', flush=True)
    return r
with ThreadPoolExecutor(threads) as ex:
    res = list(ex.map(one, jobs))   # map hands out jobs in order, so the ranking above holds
print(f'options: {len(jobs)} requests, {sum(1 for r in res if r == "cached")} cached, {sum(1 for r in res if r == "failed")} failed, {sum(1 for r in res if r == 0)} empty', flush=True)
if F._fail:
    print('failed examples:', F._fail[:5])
