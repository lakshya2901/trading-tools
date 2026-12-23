# Trade Easy

A personal NSE research setup, run locally on one Mac. Nothing here places orders.

Two programs, one brand: **Trade Easy** (sector rotation, Smart Money, volume surges, news) and **Trade Easy Flow** (order-flow and order-block terminal).

| Folder | What it is |
|---|---|
| `market-lab/` | **Trade Easy**, built on [market-lab](https://github.com/heysanjeevv/market-lab) (MIT), extended with: sector rotation across all ~2,450 listed stocks, a four-quadrant trend-cycle chart, news scoring and a news-to-price forecast, live volume surges (buying, selling, gone quiet) joined with news, a **three-lens stock scorecard** (fundamental, sentiment, technical, read side by side), and a Smart Money ranking toggle (price structure or order flow). |
| `tredye-noti/` | **Trade Easy Flow**, built on [tredye-noti](https://github.com/rohitprasad-code/tredye-noti), extended with an **Angel One** market-data provider (`src/angel/client.js`) and Setup Score as the default sort. |
| `backtests/` | Entry-time backtests: on the stocks (5-minute bars) and on real option premiums from Groww's backtesting API. Results are in `backtests/out` and `backtests/cache`. |
| `sahi-scripts/` | **Trade Easy Confluence**, an indicator for SAHI Charts (SahiScript, Pine v6): regime (200 EMA + BOS/CHoCH), location (order block, VWAP, previous-day levels), trigger (Supertrend flip, RSI divergence, volume spike). It doesn't repaint, shows its own on-chart statistics, and comes with a backtest. |
| `openalgo-strategies/` | An order-block strategy script for OpenAlgo's `/python` tab (Analyzer Mode first). |
| `trading.sh`, `*.command` | One command to start, stop and check both programs. |

## Run

```bash
./trading.sh start     # Trade Easy on :8810, Trade Easy Flow on :4600
./trading.sh status
./trading.sh stop
```

Each program keeps its own keys, none of which are in this repository:

* **Trade Easy:** save your Angel One keys from its page (`data/settings.json`, git-ignored). `market-lab/install.sh` builds its Python environment.
* **Trade Easy Flow:** create `tredye-noti/.env` with `MARKET_DATA_PROVIDER=angel` and `ANGEL_API_KEY`, `ANGEL_CLIENT_CODE`, `ANGEL_MPIN`, `ANGEL_TOTP_SECRET`. Needs Node 22.5 or newer; run `npm ci` once.

## What the backtests found

On 55 sessions, the Smart Money top-3 list at any entry time showed no reliable edge. On real option premiums, buying the ATM call or put and exiting at +5 or +10 points averaged below zero, and costs made it worse. See `backtests/`.

## Notes

* Educational research code, not investment advice.
* `tredye-noti` is a modified copy of an upstream project whose `LICENSE` file is empty (its README says MIT). Check with the author before making this repository public.
* The original MIT copyright notice of market-lab is kept in `market-lab/LICENSE`, with the modifications line added.

© 2026 Made with love by Lakshya Babel
