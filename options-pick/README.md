# Option picks for the order-block chain: does buying them pay?

Trade Easy Flow shows, for each stock in its order-block chain, which option to buy (strike, expiry, premium, stop and target
premiums) and seven checks: order-block setup, futures OI build-up, **today's volume profile** (price vs POC and value area,
POC drift), option writers (OI added on puts vs calls near the money), room to the target before an OI wall, liquidity, and
reward vs risk at the option's price.

`backtest.js` replays Dec 1-22, 2026 on **real December option prices and OI from Sahi** (1-minute candles): Flow's own causal
order-block detector gives the signals, the dashboard's own `pickOption()` (fed only with data up to each signal minute) picks
the contract and scores the checks, and the option is bought and sold at its own minute prices, exiting at the stock's stop or
first target or 15:15. Costs: brokerage, STT, exchange, SEBI, stamp, GST and 0.5 % slippage each way.

## Result ([results.txt](results.txt)): no edge

| 1,494 option buys, 60 stocks, 16 sessions | trades | win | net, % of premium |
|---|---|---|---|
| Every signal | 1,494 | 36 % | **−1.7 %** (−₹636 a lot), the same in both halves |
| Volume profile passes / fails | 736 / 758 | 38 / 34 % | −1.8 % / −1.6 % |
| Futures OI build-up passes / fails | 230 / 1,264 | 31 / 37 % | −2.4 % / −1.6 % |
| Option writers pass / fail | 691 / 786 | 38 / 34 % | −1.9 % / −1.6 % |
| Every check passes ("ALL CLEAR") | 24 | 29 % | −1.5 % (±2.4: too few to judge) |

The stock itself moved 0.00 R on average after these signals, so there is no direction for an option to amplify; the spread and
time decay then make the option lose. No check, nor all of them together, changed that.

Limits: three weeks of one expiry; the live setup score (which uses the cloud order-flow feed) cannot be replayed, so the
signals are Flow's order-block detector alone; the room-to-target check needs the whole chain and was left unknown; spreads
were assumed (0.5 % each way). A longer test needs past option prices (Groww's backtest API has every contract since 2020).

Run: `node backtest.js 60 && node analyze.js` (needs a Sahi key saved in Trade Easy Flow; downloads are cached in `cache/`).
