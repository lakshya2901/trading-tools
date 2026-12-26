"""December series (the day after the November expiry to the last day): a PUT only, one lot of the first out-of-the-money strike, on every
purple stock. Columns: the earlier rule (out -500 / take +1,000) and the quick exit (2 moves up -> sell, 1 move back -> sell; a move is one
tick or 1 % of the premium). Reads trades_dec.json (purple.js with DEC_FROM / PUTS_ONLY / ALLNIFTY / ALL_STOCKS), writes lists/dec_*.csv."""
import csv, json, os
from collections import defaultdict
from statistics import mean

HERE = os.path.dirname(os.path.abspath(__file__))
T = json.load(open(os.path.join(HERE, 'trades_dec.json')))
DAYS = sorted({d for d in json.load(open(os.path.join(HERE, 'days', '_days.json'))) if d >= '2026-11-24'})
V = [('trail_a', 'TRAILING: stop -500, trail 300 after +300, bounce out at -100'), ('trail_d', 'TRAILING ONLY: same, but NO early bounce exit for losers'), ('trail_b', 'TRAILING tighter: -300, trail 200 after +200, bounce -50'), ('trail_c', 'TRAILING looser: -700, trail 500 after +500, bounce -200'), ('r500_1000', 'earlier rule: out -500 / take +1,000'), ('scalp_tick', 'QUICK EXIT, a move = 1 tick (Rs 0.05)'), ('scalp_pct', 'QUICK EXIT, a move = 1 % of the premium')]
GROUPS = [('PUT on every purple stock that points DOWN (bearish)', lambda t: t['side'] == 'bear'),
          ('PUT on every purple stock that points UP (bullish), against its signal', lambda t: t['side'] == 'bull'),
          ('PUT on EVERY purple stock, either direction', lambda t: True)]


def st(rows, k):
    if not rows:
        return None
    pl = [t[k] for t in rows]
    w = [x for x in pl if x > 0]
    l = [x for x in pl if x <= 0]
    byday = defaultdict(int)
    for t in rows:
        byday[t['day']] += t[k]
    how = [t.get(k + '_how') for t in rows]
    mins = [t.get(k + '_mins', 0) for t in rows]
    return dict(n=len(rows), win=100 * len(w) / len(rows), tot=sum(pl), avg=mean(pl), aw=mean(w) if w else 0, al=mean(l) if l else 0,
                days=len(byday), pos=100 * sum(1 for v in byday.values() if v > 0) / len(byday), best=max(byday.values()), worst=min(byday.values()),
                how={h: how.count(h) for h in sorted(set(how), key=str)}, mins=mean(mins), cap=mean(t['cost'] for t in rows))


out = []
P = out.append
P(f"December series: {DAYS[0]} to {DAYS[-1]} ({len(DAYS)} trading days), near expiry 29 Dec; {len(T)} purple stock-days, first purple minute each, 09:30-14:30")
P('one lot of the first out-of-the-money PUT, bought at the close of that minute + 0.5 %; costs and 0.5 % slippage each way included; no calls\n')
for name, f in GROUPS:
    rows = [t for t in T if f(t)]
    P('=' * 140)
    P(f'{name}: {len(rows)} trades on {len({t["day"] for t in rows})} days')
    for k, label in V:
        s = st(rows, k)
        if not s:
            continue
        P(f"  {label:<44} won {s['win']:>3.0f}% (avg win {s['aw']:>5.0f} / avg loss {s['al']:>6.0f}) | total Rs {s['tot']:>8,.0f} | per trade {s['avg']:>6.1f} | days in profit {s['pos']:>3.0f}% | best day {s['best']:>6,.0f} worst day {s['worst']:>7,.0f} | held {s['mins']:>4.1f} min | exits {s['how']}")
    if rows:
        P(f"  average money tied up per trade: Rs {mean(t['cost'] for t in rows):,.0f}")
    P('')
os.makedirs(os.path.join(HERE, 'lists'), exist_ok=True)
for fname, f in (('dec_put_on_bearish', GROUPS[0][1]), ('dec_put_on_bullish', GROUPS[1][1]), ('dec_put_on_all_purple', GROUPS[2][1])):
    with open(os.path.join(HERE, 'lists', fname + '.csv'), 'w', newline='') as fh:
        w = csv.writer(fh)
        w.writerow(['date', 'time', 'stock', 'signal points', 'nifty % vs prev close', 'stock price', 'put bought', 'buy price', 'lot', 'cost of 1 lot', 'days to expiry',
                    'P&L out-500/take+1000', 'exit', 'minutes', 'P&L QUICK EXIT 1 tick', 'exit', 'minutes', 'P&L QUICK EXIT 1%', 'exit', 'minutes'])
        for t in sorted((t for t in T if f(t)), key=lambda t: (t['day'], t['time'])):
            w.writerow([t['day'], t['time'], t['sym'], t['side'], t['np'], t['ltp'], t['opt'], t['buy'], t['lot'], t['cost'], t['dte'],
                        t['r500_1000'], t['r500_1000_how'], t['r500_1000_mins'], t['scalp_tick'], t['scalp_tick_how'], t['scalp_tick_mins'], t['scalp_pct'], t['scalp_pct_how'], t['scalp_pct_mins']])
P('=' * 140)
P('WHAT THE TRAILING RULE DID, trade by trade (all 212 puts; main settings: stop -500, trail 300 after +300, bounce out at -100)')
by = defaultdict(list)
for t in T:
    by[t['trail_a_how']].append(t)
for h in sorted(by, key=lambda x: -len(by[x])):
    r = by[h]
    P(f"  exit by {h:<7} {len(r):>4} trades | total Rs {sum(t['trail_a'] for t in r):>8,} | avg Rs {mean(t['trail_a'] for t in r):>6.0f} | the SAME trades under the plain -500/+1,000 rule: Rs {sum(t['r500_1000'] for t in r):>8,} | held {mean(t['trail_a_mins'] for t in r):.0f} min")
peaked = [t for t in T if t['trail_a_peak'] >= 300]
P(f"  {len(peaked)} of {len(T)} trades got to at least +Rs 300 at their best (the trail switched on); they ended with Rs {sum(t['trail_a'] for t in peaked):,} in total, "
  f"{mean(t['trail_a'] for t in peaked):.0f} each; the best point they reached averaged Rs {mean(t['trail_a_peak'] for t in peaked):.0f}, so about Rs {mean(t['trail_a_peak'] - t['trail_a'] for t in peaked):.0f} each was given back")
big = [t for t in T if t['trail_a_peak'] >= 1000]
P(f"  {len(big)} trades touched +Rs 1,000 at some point; trailing kept Rs {mean(t['trail_a'] for t in big):.0f} of it on average (the fixed target banks 1,000 on those)")
P('')
os.makedirs(os.path.join(HERE, 'lists'), exist_ok=True)
with open(os.path.join(HERE, 'lists', 'dec_trailing_sl_all_purple.csv'), 'w', newline='') as fh:
    w = csv.writer(fh)
    w.writerow(['date', 'time', 'stock', 'signal points', 'stock price', 'put bought', 'buy price', 'lot', 'cost of 1 lot', 'best profit reached (Rs)',
                'P&L TRAILING (main)', 'exit', 'minutes held', 'P&L tighter', 'P&L looser', 'P&L trailing only (no bounce exit)', 'P&L earlier rule (-500/+1000)'])
    for t in sorted(T, key=lambda t: (t['day'], t['time'])):
        w.writerow([t['day'], t['time'], t['sym'], t['side'], t['ltp'], t['opt'], t['buy'], t['lot'], t['cost'], t['trail_a_peak'], t['trail_a'], t['trail_a_how'], t['trail_a_mins'], t['trail_b'], t['trail_c'], t['trail_d'], t['r500_1000']])
txt = '\n'.join(out)
open(os.path.join(HERE, 'report_dec.txt'), 'w').write(txt)
print(txt)
