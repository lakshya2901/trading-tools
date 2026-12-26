# Does buying the "purple" option picks pay? A year of 1-minute data

"Purple" is Trade Easy Flow's tradeable-now highlight on the order-block chain: the stock is listed with a setup score of 50 or more, the
picked option is liquid, and its reward at the stock's stop and first target is at least 1:1.

Everything runs through Flow's own code (`tredye-noti/src`) with the clock set to each minute, on Groww's 1-minute history for Dec 24 2025 -
Dec 24 2026 (stocks, Nifty, stock futures with open interest, expired option contracts). Nothing after a minute is visible at that minute.

| step | script |
|---|---|
| download the year's stocks, Nifty, futures | `fetch_base.py`, `build_days.py` (one file per trading day) |
| pass 1: replay each day, record every minute a stock is listed with setup >= 50 | `day.js` |
| which option contracts the signals need, download them | `need_options.py`, `fetch_opts.py` |
| pass 2: purple on the rebuilt option chain, then trade one out-of-the-money option | `purple.js` |
| the results | `report.py` (year, `report.txt`, `lists/`), `report_dec.py` (December series, `report_dec.txt`) |

Needs a Groww key in `GROWW_KEY` / `GROWW_SECRET` (never saved by these scripts). The downloaded data is large (5 GB) and not in the repo.

## Results (one lot, net of brokerage, taxes and 0.5 % slippage each way)

Whole year, the 22 most liquid F&O stocks, out -Rs 500 / take +Rs 1,000:

| list | trades | won | year total |
|---|---|---|---|
| Nifty below yesterday -> puts on bearish stocks | 202 | 17 % | -Rs 55,121 |
| Nifty above yesterday -> calls on bullish stocks | 206 | 24 % | -Rs 36,753 |
| puts on bearish stocks, any Nifty | 364 | 19 % | -Rs 93,093 |

December series (all 220 stocks, a put on every purple stock, 212 trades): fixed -500/+1,000 -Rs 33,201; quick exit (2 moves up or 1 back)
-Rs 49,809; trailing stop on winners only -Rs 31,647; trailing plus an early "get out near flat" order for losers -Rs 42,412.

No exit rule made it profitable: the signal does not beat the option's spread, time decay and costs. Limits: today's lot sizes for the whole
year; the order-book depth and live buy/sell split behind the real dashboard were never recorded; 22 of the 80 most liquid stocks for the year.
