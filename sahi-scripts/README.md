# Trade Easy scripts for SAHI

Four indicators:

| Script | For | Buy / sell rule |
|---|---|---|
| [`trade_easy_confluence.pine`](trade_easy_confluence.pine) | Intraday swings, 15/30-minute | Regime + location + trigger agree |
| [`trade_easy_scalper.pine`](trade_easy_scalper.pine) | 5-10 option-point scalps, 1/3-minute | Trend pullback, fade, or opening range |
| [`trade_easy_price_structure.pine`](trade_easy_price_structure.pine) | Trade Easy's price structure | Break and retest of a BOS / CHoCH |
| [`trade_easy_ob_fvg.pine`](trade_easy_ob_fvg.pine) | Order blocks and fair value gaps | First touch of a zone, with the trend |

## Trade Easy Confluence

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


## Trade Easy Scalper: small, quick scalps

File: [`trade_easy_scalper.pine`](trade_easy_scalper.pine). Put it on a **1- or 3-minute** chart of NIFTY or BANKNIFTY (to trade their options) or a liquid stock. Install it the same way: Indicators, then New script, then Save. It has three styles, and you pick one in the settings:

| Style | Long signal (shorts are the mirror image) |
|---|---|
| **Trend pullback** (default) | 9 EMA above 21 EMA, 21 EMA rising, and price above the session average. Price dips back to the 21 EMA or the average, then a green candle closes above the previous candle's high. |
| **Fade to average** | The market is flat. A candle pokes below the band (session average minus 2 standard deviations) and closes back inside. |
| **Opening range breakout** | A candle closes above the first 15 minutes' high, above the session average. |

- **Targets and stops are set in option points** (default +10 / -5) and converted to chart points with the delta you enter (ATM is about 0.5). A ▲ means buy the call, a ▼ means buy the put.
- **The session average** is VWAP when the chart has volume. **Index charts have no volume** (on NIFTY and BANKNIFTY every candle shows zero), so there it's the average of the day's typical prices.
- **The dashboard shows:**
  - the **break-even win rate** for your target, stop and costs
  - **today's** signals and option points after costs
  - the **history on this chart**: every past signal traded by the same rules, in option points **after costs**

### What testing showed (honestly)

**Index candles:** NIFTY and BANKNIFTY 1-minute, 138 sessions (Jun 8 to Dec 23, 2026, from Angel One). Settings were compared on the first 92 sessions and reported on the last 46. The option-point figures here use a delta-0.5 estimate.

**Real options:** every NIFTY signal was also traded on the **actual ATM weekly option**, using real 1-minute premiums from Groww's backtesting API. Costs at one lot (65 qty) included brokerage, STT 0.15% on the sell, exchange charges, GST, stamp duty and 0.15 points of spread each side: a median **1.3 option points per round trip**.

| NIFTY, real ATM options, average per trade | Before costs | **After costs** (unseen sessions) |
|---|---|---|
| Trend pullback, +5 / -5 points | -0.2 | **-1.6** |
| Trend pullback, +10 / -5 points | +0.2 | **-1.2** |
| Trend pullback + 15-min EMA, +10 / -10 | +0.3 | **-1.0** |
| Same entry times, **coin-flip side** | about 0 | -0.9 to -1.7 |

- **No rule had a directional edge.** The signals did no better than a coin flip on the side, so after costs every version loses about the cost per trade.
- **The other styles were no better** (index test): fading the extremes -2.2, opening range -0.7 option points per trade on unseen sessions. BANKNIFTY was worse, because its options cost about 2.9 points per round trip.
- **Costs are the problem.** A 5-point target pays 1.3 points of cost, so you need to win well over half the time just to break even. The dashboard shows that number.
- **More lots help a little.** At 5 lots the flat brokerage per point falls to a fifth, but the edge before costs is still about zero.

So use the scalper to test ideas **live, on paper**. If the on-chart history for your instrument, timeframe and settings stays positive after costs over a few hundred trades, that's worth a closer look. A few dozen good trades is luck.

### Rerun the scalping tests

```bash
cd scalp
python fetch_angel.py data 200          # 1-minute NIFTY and BANKNIFTY from Angel One (uses Trade Easy Flow's session)
python run_index.py                     # index-level test, all styles, in-sample vs unseen
GROWW_KEY=... GROWW_SECRET=... python option_test.py   # real ATM options (Groww asks you to approve the API session daily)
```

Results: [`scalp/results_index.txt`](scalp/results_index.txt), [`scalp/results_options.txt`](scalp/results_options.txt).

## Trade Easy Price Structure

**What it draws:** Trade Easy's own structure read, rule for rule, checked against Trade Easy's code (443 of 443 BOS/CHoCH events identical on three stocks).
- **Swings:** labelled HH / HL / LH / LL. Swing size 2 on 1- and 5-minute charts, 3 above, like Trade Easy.
- **BOS / CHoCH:** a close beyond the last swing. With the trend it's a BOS, against it a CHoCH.
- **Liquidity:** yesterday's high, low and close, the first 15 minutes' range, and today's sweeps of yesterday's high and low.

**Where to buy and sell (break and retest):**
- **BUY:** after a bullish BOS or CHoCH, the **first candle that comes back to the broken level and closes back above it, green**, while structure is still bullish.
- **SELL:** the mirror image after a bearish break.
- **Exits:** stop beyond the retest candle, target 2R. The dashboard shows the current bias ("look for buys / sells"), the last break, the recent swing sequence, and every past signal's result after costs.

## Trade Easy Order Block + FVG

**What it draws:**
- **Order blocks:** Trade Easy's, meaning the last opposite-colour candle in the 14 candles before each BOS / CHoCH. Green boxes are demand, red are supply.
- **FVGs:** three-candle gaps, teal for bullish and pink for bearish.
- **Used zones:** they turn grey once broken, filled or expired.

**Where to buy and sell:**
- **BUY:** the **first touch** of an untested bullish order block or unfilled bullish FVG, in a bullish structure trend. The candle dips into the zone, doesn't close below it, and closes green.
- **SELL:** the mirror image in a bearish trend.
- **"A+":** an order block and an FVG were touched together.
- **Exits:** stop beyond the zone, target 2R. The dashboard lists the **nearest untested buy and sell zones** with their prices.

## What testing showed for these two

**Test set:** 220 F&O stocks over 68 sessions. Settings were compared on the first 45 sessions and reported on the last 23. Costs were 0.08% of price per round trip. Results are in [`structure/results_5m.txt`](structure/results_5m.txt) and [`structure/results_15m.txt`](structure/results_15m.txt).

| Unseen sessions, average per trade after costs | 5-minute | 15-minute |
|---|---|---|
| Price structure: break and retest | -0.57R | -0.30R |
| Order block / FVG, with the trend | -0.32R | -0.23R |
| Order block / FVG, ignoring FVGs under 0.3 ATR (the default) | -0.29R | **-0.21R** |

- **Before costs, both average about 0R a trade,** the same as a coin flip on the side.
- **Order blocks and FVGs do better than the retest**, and ignoring tiny FVGs helped in both halves on both timeframes. That's why it's the default.
- **The "A+" overlaps were too rare to judge** (36 trades in the unseen sessions).
- **Read them as maps** of where structure says buyers or sellers should be, not as signals to follow blindly.

Educational research tool, not investment advice. © 2026 Made with love by Lakshya Babel.
