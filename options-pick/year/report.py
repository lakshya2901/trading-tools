"""The year's results from trades.json (purple.js): the three lists you asked for, plus the other two combinations for comparison.
Every trade is one lot, 1-minute prices, net of brokerage / taxes / 0.5 % slippage each way. Per trade: out at -Rs 500, take +Rs 1,000
unless the variant says otherwise. Writes lists/*.csv and report.txt."""
import csv
import json
import os
import sys
from collections import defaultdict
from statistics import mean

HERE = os.path.dirname(os.path.abspath(__file__))
T = json.load(open(os.path.join(HERE, 'trades.json')))
DAYS = json.load(open(os.path.join(HERE, 'days', '_days.json')))
DAYS = [d for d in DAYS if d >= '2025-12-24' and d not in ('2026-02-01', '2026-05-27')]   # those two have no signals (Flow's hours table calls them closed)
V = {'r500_1000': 'out -500 / take +1,000', 'r500_1500': 'out -500 / take +1,500', 'r500_2000': 'out -500 / take +2,000',
     'r500_none': 'out -500 / no target', 'r1000_1000': 'out -1,000 / take +1,000'}
TH = 0.3   # a "clear" Nifty move, percent from yesterday's close

LISTS = [
    ('A1  Nifty BEARISH (below yesterday)  -> bearish stocks, PUT only', lambda t: t['side'] == 'bear' and t['np'] is not None and t['np'] < 0),
    ('A2  Nifty BULLISH (above yesterday)  -> bullish stocks, CALL only', lambda t: t['side'] == 'bull' and t['np'] is not None and t['np'] > 0),
    ('B   PUT only on bearish stocks, ANY Nifty', lambda t: t['side'] == 'bear'),
    ('--  PUT while Nifty is BULLISH (against the market)', lambda t: t['side'] == 'bear' and t['np'] is not None and t['np'] >= 0),
    (f'A1s Nifty down more than {TH}%  -> PUT', lambda t: t['side'] == 'bear' and t['np'] is not None and t['np'] <= -TH),
    (f'A2s Nifty up more than {TH}%    -> CALL', lambda t: t['side'] == 'bull' and t['np'] is not None and t['np'] >= TH),
]


def stats(rows, k):
    if not rows:
        return None
    pl = [t[k] for t in rows]
    wins = [x for x in pl if x > 0]
    loss = [x for x in pl if x <= 0]
    byday = defaultdict(int)
    for t in rows:
        byday[t['day']] += t[k]
    dv = [byday.get(d, 0) for d in DAYS]
    cum = peak = dd = 0
    for d in DAYS:
        cum += byday.get(d, 0)
        peak = max(peak, cum)
        dd = max(dd, peak - cum)
    how = [t.get(k + '_how') for t in rows]
    half = DAYS[len(DAYS) // 2]
    return {
        'n': len(rows), 'win': 100 * len(wins) / len(rows), 'total': sum(pl), 'avg': mean(pl),
        'avgwin': mean(wins) if wins else 0, 'avgloss': mean(loss) if loss else 0,
        'days': len(byday), 'perday_all': sum(pl) / len(DAYS), 'perday_traded': sum(pl) / max(1, len(byday)),
        'pos_days': 100 * sum(1 for d in byday.values() if d > 0) / max(1, len(byday)),
        'best': max(byday.values()), 'worst': min(byday.values()), 'dd': dd,
        'cap': mean(t['cost'] for t in rows), 'tgt': how.count('target'), 'stp': how.count('stop'), 'end': how.count('15:15'),
        'h1': sum(t[k] for t in rows if t['day'] < half), 'h2': sum(t[k] for t in rows if t['day'] >= half),
        'n1': sum(1 for t in rows if t['day'] < half), 'n2': sum(1 for t in rows if t['day'] >= half),
    }


def line(s):
    if not s:
        return '   no trades'
    return (f"{s['n']:>5} trades on {s['days']:>3} days | won {s['win']:>4.0f}% (avg win {s['avgwin']:>5.0f} / avg loss {s['avgloss']:>5.0f}) | "
            f"year total {s['total']:>9,.0f} | per trade {s['avg']:>6.1f} | per day traded {s['perday_traded']:>6.0f}")


out = []
P = out.append
n_signal_days = len(DAYS)
P(f'{len(T)} purple trades over {n_signal_days} trading days ({DAYS[0]} to {DAYS[-1]}); 1 lot each, first purple minute of each stock each day (09:30-14:30)')
P('(calls were only downloaded for signals while Nifty was above yesterday\'s close, so there is no calls-on-any-day list)')
P('purple = the dashboard\'s own near-expiry option pick passes setup >= 50, liquid, reward >= 1:1; traded = the first out-of-the-money option, net of costs\n')
for name, f in LISTS:
    rows = [t for t in T if f(t)]
    P('=' * 150)
    P(name)
    for k, label in V.items():
        P(f'  {label:<26}' + line(stats(rows, k)))
    s = stats(rows, 'r500_1000')
    if s:
        P(f"\n  main rule (out -500 / take +1,000): hit the target {s['tgt']}, stopped {s['stp']}, held to 15:15 {s['end']} | avg capital per trade Rs {s['cap']:,.0f}")
        P(f"  per day over ALL {n_signal_days} days Rs {s['perday_all']:,.0f} | days in profit {s['pos_days']:.0f}% of the days traded | best day Rs {s['best']:,.0f} | worst day Rs {s['worst']:,.0f} | deepest fall from a peak Rs {s['dd']:,.0f}")
        P(f"  first half of the year Rs {s['h1']:,.0f} ({s['n1']} trades) | second half Rs {s['h2']:,.0f} ({s['n2']} trades)")
        months = defaultdict(lambda: [0, 0])
        for t in rows:
            months[t['day'][:7]][0] += t['r500_1000']
            months[t['day'][:7]][1] += 1
        P('  by month: ' + ' | '.join(f"{m[2:]} {v[0]:+,.0f} ({v[1]})" for m, v in sorted(months.items())))
    P('')

os.makedirs(os.path.join(HERE, 'lists'), exist_ok=True)
cols = ['day', 'time', 'sym', 'side', 'np', 'ltp', 'opt', 'buy', 'lot', 'cost', 'stopTicks', 'dte', 'r500_1000', 'r500_1000_how', 'r500_1000_mins', 'r500_1500', 'r500_2000', 'r500_none', 'r1000_1000']
for fname, f in (('A1_nifty_bearish_PE', LISTS[0][1]), ('A2_nifty_bullish_CE', LISTS[1][1]), ('B_PE_any_nifty', LISTS[2][1])):
    with open(os.path.join(HERE, 'lists', fname + '.csv'), 'w', newline='') as fh:
        w = csv.writer(fh)
        w.writerow(['date', 'time', 'stock', 'side', 'nifty % vs prev close', 'stock price', 'option bought (strike type)', 'buy price', 'lot', 'cost of 1 lot', 'stop = ticks',
                    'days to expiry', 'P&L out-500/take+1000', 'exit', 'minutes held', 'P&L take+1500', 'P&L take+2000', 'P&L no target', 'P&L out-1000/take+1000'])
        for t in sorted((t for t in T if f(t)), key=lambda t: (t['day'], t['time'])):
            w.writerow([t.get(c) for c in cols])
txt = '\n'.join(out)
open(os.path.join(HERE, 'report.txt'), 'w').write(txt)
print(txt)
