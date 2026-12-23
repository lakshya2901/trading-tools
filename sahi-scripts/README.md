# Trade Easy Confluence: a SAHI indicator

One indicator that only signals when three independent things agree:

| Role | Answers | Used here |
|---|---|---|
| **1. Regime** | Long or short? | 200 EMA **and** market structure (BOS / CHoCH); optional higher-timeframe EMA |
| **2. Location** | Where is it worth acting? | A fresh **order block**, the session **VWAP**, or **yesterday's high / low / close** |
| **3. Trigger** | When? | **Supertrend flip**, **RSI divergence**, or a **volume spike** in the trade's direction |

File: [`trade_easy_confluence.pine`](trade_easy_confluence.pine). It's written in SahiScript, SAHI's Pine v6-compatible language.

## Put it on SAHI (2 minutes)

1. Open a chart on **web.sahi.com** (it syncs to the SAHI app afterwards).
2. **Indicators → New script**, delete the template, paste the whole file.
3. Press **Save** (it saves to *My scripts* and applies it).
4. Use a **15-minute or 30-minute** chart. The settings are in candles, and these timeframes did best in testing (see below).

If the editor reports an error, copy its message and line number. The script parses as valid Pine, but SAHI's language reference isn't fully published yet.

## What you see

- **Green ▲ / red ▼**: a signal on a *closed* candle. Hover it for the zone, the trigger, the stop and the target.
- **Boxes**: order blocks (green for demand, red for supply). They turn grey once broken or expired.
- **Dashed lines with BOS / CHoCH**: structure breaks.
- **Gold line**: 200 EMA. **Blue**: session VWAP. **Grey**: yesterday's high, low and close.
- **Blue / red / green lines after a signal**: entry, stop and target.
- **Dashboard (bottom right)**: each of the three roles right now, the last signal, and the **history on this chart**. That's every past signal traded with the same rules (fill at the next open, stop, 2R target, square off at 15:15), with win rate, average R and profit factor after costs.

## It doesn't repaint

- **Swing points** are confirmed only after their right-side candles close.
- **Order blocks** only exist once structure breaks.
- **Signals** print only on a closed candle.

The Python twin of the logic ([`backtest/engine.py`](backtest/engine.py)) was checked for this: cutting the data right after each signal changes **no** signal, stop or risk. The popular open-source SMC library this started from ([joshyattridge/smart-money-concepts](https://github.com/joshyattridge/smart-money-concepts), MIT) uses future candles for its swing points, so its signals move after the fact. This version fixes that.

## What the backtest says (read this before trading it)

The test covered 220 F&O stocks over 68 sessions (Sep 15 to Dec 23, 2026), using the same rules as the indicator. Costs were 0.08% of price per round trip. I compared settings on the first 45 sessions and reported the last 23 separately, which the tuning never saw.

| Unseen sessions, average per trade after costs | Trigger alone | + Regime | **Full confluence** |
|---|---|---|---|
| 5-minute candles | -0.25R | -0.24R | -0.24R |
| 15-minute candles | -0.13R | -0.11R | **-0.08R** (±0.05) |
| 30-minute candles | -0.09R | -0.07R | **-0.06R** (±0.04) |

- **The idea is sound.** Each role improves on the one before, on every timeframe and in both halves of the data. Confluence really is better than a single "magic" indicator.
- **It still isn't a money machine.** Before costs it is roughly break-even. After costs it loses slightly: stops are small (median 0.45% of price on 5-minute, 0.83% on 15-minute), so costs take a big share of R. Longer candles help for that reason.
- **Settings that looked better didn't hold up.** "Two triggers must agree", "order blocks only" and "RSI divergence only" had tiny samples and flipped from winning to losing between the two halves. That's overfitting. They're available as settings, but they're not the defaults.
- **On-chart statistics vary a lot by stock.** On 15-minute candles RELIANCE showed +0.45R from 11 trades, INFY -0.36R from 8. Don't pick stocks by their past stats, because a dozen trades is mostly luck.

So use it as a **filter**: it keeps you out of trades where trend, location and timing don't line up. It is not an automatic system.

## Check that SAHI shows the same thing

In the settings, set **Statistics from = 15 Sep 2026** and **to = 23 Dec 2026**, open RELIANCE on 15 minutes, and compare with the backtest: about **11 trades, win ~64%**. Expect small differences, because SAHI's prices come from its own feed (the backtest used Yahoo candles), and a few-paise difference can move a swing point.

## SAHI limits that apply

- **No strategy backtests on SAHI yet.** That's why the indicator keeps its own statistics in the dashboard.
- **Alerts don't notify yet.** The alert conditions are included and will fire once SAHI turns them on.
- **Limits:** up to 20 saved scripts. Drawings are capped (oldest removed first).

## Rerun the backtest

```bash
cd backtest
python run.py <folder of 5-minute .pkl candles> <fno-sectors.json> out 15     # 5, 15 or 30
```

Educational research tool, not investment advice. © 2026 Made with love by Lakshya Babel.
