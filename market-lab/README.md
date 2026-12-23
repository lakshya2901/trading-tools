# Trade Easy: an NSE market dashboard you run on your own computer

A free, open-source dashboard for the Indian stock market. It runs on **your** computer, fetches **public**
data, and does every calculation locally. Nobody sends you tips:
you look at the market and decide for yourself.

> **Educational software, not investment advice.** The authors are not SEBI-registered investment advisers or
> research analysts. Patterns, backtests and research notes are produced by fixed rules from public data and may be
> wrong or delayed. Backtests are not promises: past results do not predict future returns. You are responsible for
> every trade you take.

![Smart Money: every F&O stock's move since the open, the strongest and weakest stocks, sectors and live tiles](docs/smart-money.jpg)

<table><tr>
<td width="50%"><img src="docs/stock-chart.jpg" alt="Stock chart with order blocks, fair value gaps, structure and liquidity"><br><sub><b>Charts:</b> order blocks, fair-value gaps, structure and liquidity, with the swing rules' past trades one click away</sub></td>
<td width="50%"><img src="docs/research-note.jpg" alt="Plain-language company note: business, results, valuation"><br><sub><b>Research note:</b> what the company does in plain words, quarterly results and valuation from NSE filings</sub></td>
</tr><tr>
<td width="50%"><img src="docs/sector-map.jpg" alt="Sector Map: which sectors are beating Nifty today"><br><sub><b>Sector Map:</b> which sectors are beating Nifty, and the stocks inside them</sub></td>
<td width="50%"><img src="docs/replay.jpg" alt="Smart Money Replay of a past session"><br><sub><b>Replay:</b> play any saved day again, minute by minute</sub></td>
</tr></table>

## What's new (December 2026)
- **12 brokers instead of one.** Connect Angel One, Zerodha, Upstox, Dhan, Groww, FYERS, Kotak Neo, 5paisa, mStock, Shoonya, Flattrade or Paytm Money. Each has its own step-by-step guide inside the app.
- **Lighter and faster.** No glass blur, glow or looping animation, so the page uses about a tenth of the computer's effort it used before. Dark theme by default, light theme one click away, and Smart Money fills any screen size.
- **Sectors on the left of Smart Money.** Point at a sector to light up its stocks; click it to keep it selected and list every stock in it with its move. Click a stock in the list to open its chart.
- **Tiles blink** green when a price rises and red when it falls; the three big tiles show their chart and volume across the full width.
- **Steadier live feed.** If your broker's connection goes quiet for a minute during market hours, Trade Easy reconnects by itself, and a new day always starts with fresh data.
- **Better research notes.** Readable in dark mode, and the Wikipedia summary is shown only when the page really belongs to that company.

⭐ **If this helps you, please star the repo.** It helps other traders find it.

## Quick start (no coding needed)

**You do not need Claude or any AI subscription.** No paid account of any kind. This is ordinary free software that runs on your own computer.

**What you need**
- Any Windows, Mac or Linux computer with an internet connection
- **Python** (free) from [python.org/downloads](https://www.python.org/downloads/)
  - On Windows, tick **"Add python.exe to PATH"** at the bottom of the installer
- About **1 GB** of free disk space, and **10-20 minutes** for the first setup

**Windows**
1. Click the green **Code** button at the top of this page, then **Download ZIP**
2. Right-click the ZIP file and choose **Extract All**
3. Open the **extracted** folder (not the ZIP itself) and double-click **`install.bat`**. The first run takes 10-20 minutes; keep the window open
   - If a blue **"Windows protected your PC"** box appears, click **More info**, then **Run anyway**. It shows for any script downloaded from the internet
   - If it says Python was not found, install Python from python.org with **"Add python.exe to PATH"** ticked, then run `install.bat` again
4. When it finishes, double-click **`run.bat`**. The dashboard opens in your browser at **http://localhost:8810**

**Mac**
1. Click **Code**, then **Download ZIP**, then double-click the ZIP to unpack it
2. Open **Terminal** (press Cmd+Space, type "Terminal") and run:
   ```bash
   cd ~/Downloads/market-lab-main
   bash install.sh
   ```
3. After that, start it any time with:
   ```bash
   cd ~/Downloads/market-lab-main && bash run.sh
   ```

The dashboard keeps running while the window (or Terminal) stays open, and prices update on their own.
To refresh the history and re-run the backtest, run `install.bat` (Windows) or `bash install.sh` (Mac) again.

## Live prices: free, or your own broker's API

At the very top of the dashboard you choose where prices come from: **Free data** (delayed) or **Your own broker API** (live). Free data needs no account and is the default. Once your broker is connected, the choice disappears and the top bar only shows that you are live.

![The Live prices bar at the top of the dashboard: Free data or Your own broker API](docs/live-prices-bar.jpg)

### How to connect, in four steps

![Connecting a broker: open the panel, choose the broker, follow its steps, paste the keys](docs/connect-your-broker.gif)

1. Start Trade Easy and click **Your own broker API** at the top.
2. Choose your broker on the left. You see its cost, its speed and what to keep ready.
3. Follow the numbered steps. Where a broker asks for a redirect URL, press **Copy** and paste it exactly.
4. Paste your keys in the boxes and press **Test & save** (or **Save & log in**). Prices switch to your broker.

<table><tr>
<td width="50%"><img src="docs/broker-panel.jpg" alt="The broker panel with the guide for one broker"></td>
<td width="50%"><img src="docs/broker-form.jpg" alt="The boxes where the keys are pasted"></td>
</tr></table>

### The brokers

| Broker | API cost | Price speed | Login | Tested with a real account |
|---|---|---|---|---|
| **Angel One** | Free | Every tick, live | Automatic | Yes |
| **Zerodha** | ₹500 a month (Kite Connect plan; the free Personal plan has no market data) | Every tick, live | Once a day, on the broker’s own page | Not yet |
| **Upstox** | Free | About every 2 seconds | Automatic | Not yet |
| **Dhan** | ₹499 a month (Data APIs plan; the trading API alone has no prices) | Every tick, live | Automatic | Not yet |
| **Groww** | ₹499 a month + tax | About every 3 to 5 seconds | Automatic | Not yet |
| **FYERS** | Free (Prime is faster) | About once a minute on the free plan, every second or two on Prime | Once a day, on the broker’s own page | Not yet |
| **Kotak Neo** | Free | About every 8 to 12 seconds | Automatic | Not yet |
| **5paisa** | Free | Live, pushed by the broker | Automatic | Not yet |
| **mStock (Mirae Asset)** | Free | Every tick, live | Automatic | Not yet |
| **Shoonya (Finvasia)** | Free | Every tick, live | Once a day, on the broker’s own page | Not yet |
| **Flattrade** | Free | Every tick, live | Once a day, on the broker’s own page | Not yet |
| **Paytm Money** | See Paytm Money's current plan | About every 3 to 5 seconds | Once a day, on the broker’s own page | Not yet |

Costs were checked in December 2026; brokers change them, so look at your broker's page before you pay for anything.

**About "Tested":** Angel One has been run with a real account. The other connections are built from each broker's official documentation and checked with made-up data, but nobody has confirmed them with a real account yet. If yours works, or does not, please [open an issue](https://github.com/heysanjeevv/market-lab/issues) with the message shown in the app. **Never paste your keys in an issue.**

**Brokers that ask for a login every day:** Zerodha, FYERS, Shoonya, Flattrade and Paytm Money end the session each day; that is their rule. Press the blue **Log in** button at the top, log in on the broker's own page, and you come back to Trade Easy. If the browser does not come back by itself, copy the address it shows and paste it in the box in the panel.

### Step by step for every broker
The same guides are inside the app. Click your broker to open it.

<details>
<summary><b>Angel One</b></summary>

**Keep ready:** Your Angel One client code; Your 4-digit MPIN; Your phone, for one OTP

1. **Open SmartAPI.** Go to [smartapi.angelone.in](https://smartapi.angelone.in/) and log in with your Angel One client code. The first time it asks you to sign up once.
2. **Create an app.** Open **My Apps** → **Create an App**. Choose **Market Feeds API**, type any name, put `https://127.0.0.1` as the redirect URL and save.
3. **Copy the API key.** The new app shows an **API key**. Copy it: it goes in the first box in the app.
4. **Switch on TOTP.** Open [smartapi.angelone.in/enable-totp](https://smartapi.angelone.in/enable-totp), enter client code, MPIN and the OTP. Copy the **text key shown under the QR code**: that is your TOTP secret.
5. **Paste and test.** Paste the values in the boxes in the app and press **Test & save**. They are saved only if a test login works.

**What goes in which box**

| Box | Where it comes from |
|---|---|
| API key | From My Apps on smartapi.angelone.in |
| Client code | Your Angel One login ID |
| MPIN | The 4-digit PIN you log in with |
| TOTP secret | The text key under the QR code, not the 6-digit code |

[Angel One API documentation](https://smartapi.angelone.in/docs)

</details>

<details>
<summary><b>Zerodha</b></summary>

**Keep ready:** Your Zerodha client ID; A Kite Connect subscription (₹500 a month); Your Kite password and app code, for the daily login

1. **Make a developer account.** Go to [developers.kite.trade/signup](https://developers.kite.trade/signup) and sign up. This is separate from your Zerodha trading login.
2. **Choose the right plan.** Take the paid **Connect** plan (₹500 a month). The free **Personal** plan does not include live prices, so it will not work here. Zerodha gives the fee back as credits to people who trade actively.
3. **Create an app.** Press **Create new app**. Type any name and your Zerodha client ID. As **Redirect URL** paste exactly: `http://127.0.0.1:8810/broker/zerodha/callback`
4. **Copy the two keys.** Open the app and copy the **API key** and the **API secret**.
5. **Paste, save, log in.** Paste the two values in the app and press **Save & log in**. Zerodha's own login page opens; log in there. You come back to Trade Easy and the prices start. Zerodha asks for this login **once every day**: just press the blue **Log in** button at the top.

**What goes in which box**

| Box | Where it comes from |
|---|---|
| API key | From My Apps on developers.kite.trade |
| API secret | Press Show API secret on the same page |

[Zerodha API documentation](https://kite.trade/docs/connect/v3/)

</details>

<details>
<summary><b>Upstox</b></summary>

**Keep ready:** Your Upstox login

1. **Open Developer Apps.** Go to [account.upstox.com/developer/apps](https://account.upstox.com/developer/apps) and log in to Upstox.
2. **Open the Analytics tab.** At the top of that page choose **Analytics**. You do not need to create an app.
3. **Generate the token.** Press **Generate Token** and confirm. This token is **read-only**: it can see prices but can never place an order. It is free and works for **one year**.
4. **Copy it.** Copy the whole token. It is long, so use the copy button.
5. **Paste and test.** Paste the values in the boxes in the app and press **Test & save**. They are saved only if a test login works.

**What goes in which box**

| Box | Where it comes from |
|---|---|
| Analytics Token | From the Analytics tab of Developer Apps |

[Upstox API documentation](https://upstox.com/developer/api-documentation/analytics-token)

</details>

<details>
<summary><b>Dhan</b></summary>

**Keep ready:** Your Dhan client ID; Your Dhan PIN; The Data APIs subscription (₹499 a month)

1. **Open Dhan on the web.** Log in at [web.dhan.co](https://web.dhan.co/). Click your **Profile** and open **Trading & Data APIs**.
2. **Subscribe to Data APIs.** On that page switch on the **Data APIs** plan (₹499 a month). Without it Dhan logs you in but sends no prices.
3. **Set up TOTP.** Press **Setup TOTP** and confirm with the OTP. Dhan shows a QR code and a **text code**. Copy the text code: that is your TOTP secret.
4. **Finish TOTP.** Add the same code to an authenticator app (Google Authenticator works) and type the first 6 digits back in Dhan to confirm.
5. **Paste and test.** Paste the values in the boxes in the app and press **Test & save**. They are saved only if a test login works.

**What goes in which box**

| Box | Where it comes from |
|---|---|
| Client ID | The number in your Dhan profile |
| PIN | The PIN you log in to Dhan with |
| TOTP secret | The text code shown while setting up TOTP |

[Dhan API documentation](https://docs.dhanhq.co/api/v2/live-market-feed)

</details>

<details>
<summary><b>Groww</b></summary>

**Keep ready:** Your Groww login; A Groww Trading API subscription (₹499 a month + tax)

1. **Subscribe to the API.** Open [groww.in/trade-api](https://groww.in/trade-api), log in and take the Trading API subscription (₹499 a month + tax).
2. **Open the API keys page.** Go to [groww.in/trade-api/api-keys](https://groww.in/trade-api/api-keys). In the app you reach it through Profile → Settings → **Trading APIs**.
3. **Generate a TOTP token.** Press the small arrow beside **Generate API key** and choose **Generate TOTP token**. Type any name and press Continue.
4. **Copy both values.** Copy the **TOTP token** and the **Secret**. With this pair Trade Easy can log in by itself every day.
5. **Paste and test.** Paste the values in the boxes in the app and press **Test & save**. They are saved only if a test login works.

**What goes in which box**

| Box | Where it comes from |
|---|---|
| TOTP token | From Generate TOTP token on Groww's API keys page |
| TOTP secret | Shown with the token, next to the QR code |

[Groww API documentation](https://groww.in/trade-api/docs)

</details>

<details>
<summary><b>FYERS</b></summary>

**Keep ready:** Your FYERS client ID; Your FYERS PIN and TOTP, for the daily login

1. **Open the API dashboard.** Go to [myapi.fyers.in/dashboard](https://myapi.fyers.in/dashboard) and log in to FYERS.
2. **Create a non-trading app.** Press **Create non-trading app**. That is the data-only kind: it cannot place orders and needs no static IP.
3. **Fill in the form.** Type any name. As **Redirect URL** paste exactly: `http://127.0.0.1:8810/broker/fyers/callback` Accept the terms and press **Create**.
4. **Copy the two keys.** Copy the **App ID** (it ends in `-100` or similar) and the **App Secret**.
5. **Paste, save, log in.** Paste the two values in the app and press **Save & log in**. FYERS's own login page opens; log in there. You come back to Trade Easy and the prices start. FYERS asks for this login **once every day**: just press the blue **Log in** button at the top.

**What goes in which box**

| Box | Where it comes from |
|---|---|
| App ID | Looks like XXXXXXXXXX-100 |
| App secret | Shown once, when the app is created |

[FYERS API documentation](https://fyers.in/api-docs/v3/)

</details>

<details>
<summary><b>Kotak Neo</b></summary>

**Keep ready:** Your registered mobile number; Your client code (UCC); Your 6-digit MPIN

1. **Open Trade API.** Log in at [neo.kotaksecurities.com](https://neo.kotaksecurities.com/) or open the Kotak Neo app. Go to **More** → **Trade API**.
2. **Create an application.** Press **Create application**, type any name, and copy the **token** it shows (letters and numbers with dashes).
3. **Register TOTP.** On the same page press **TOTP Registration** and verify with mobile number, OTP and client code. When the QR code appears, also copy its **text key** (in most authenticator apps: “enter key manually”). Then confirm with the 6 digits.
4. **Find your client code.** Open your **Profile** in Neo. The 5-character client code there is your UCC.
5. **Paste and test.** Paste the values in the boxes in the app and press **Test & save**. They are saved only if a test login works.

**What goes in which box**

| Box | Where it comes from |
|---|---|
| API access token | From Trade API > Create application |
| Mobile number | 10 digits, the one registered with Kotak |
| Client code (UCC) | In your Neo profile, for example AB123 |
| MPIN | The 6-digit PIN of the Neo app |
| TOTP secret | The text key behind the QR code |

[Kotak Neo API documentation](https://www.kotakneo.com/platform/kotak-neo-trade-api/)

</details>

<details>
<summary><b>5paisa</b></summary>

**Keep ready:** Your 5paisa client code; Your 5paisa PIN; An authenticator app

1. **Open the API page.** Log in at [login.5paisa.com](https://login.5paisa.com/). Click your name (top right) → **Xstream API** → **Get API Keys**.
2. **Copy the three keys.** Copy **User Key**, **User ID** and **Encryption Key**. The page shows a few more; you only need these three.
3. **Switch on TOTP.** In your 5paisa profile open the security settings and switch on **TOTP**. When the QR code appears, copy its **text key**, then confirm with the 6 digits from your authenticator app.
4. **Find your client code.** Click your name again: the number shown there is your client code.
5. **Paste and test.** Paste the values in the boxes in the app and press **Test & save**. They are saved only if a test login works.

**What goes in which box**

| Box | Where it comes from |
|---|---|
| User key | From Xstream API > Get API keys |
| User ID | On the same page |
| Encryption key | On the same page |
| Client code | The number in your 5paisa profile |
| PIN | The PIN you log in to 5paisa with |
| TOTP secret | The text key shown while switching on TOTP |

[5paisa API documentation](https://xstream.5paisa.com/dev-docs/)

</details>

<details>
<summary><b>mStock (Mirae Asset)</b></summary>

**Keep ready:** Your mStock client code; Your mStock password

1. **Open Trading APIs.** Go to [mstock.com/trading-api](https://www.mstock.com/trading-api) and log in. Open the menu (top left) → **Products** → **Trading APIs**.
2. **Generate an API key.** Press **Generate New API Key** and choose **Type B**. This matters: a Type A key does not work here. Copy the key.
3. **Generate TOTP.** On the same page press **Generate TOTP** and copy the **text key** shown with the QR code.
4. **Paste and test.** Paste the values in the boxes in the app and press **Test & save**. They are saved only if a test login works.

**What goes in which box**

| Box | Where it comes from |
|---|---|
| API key (Type B) | From Products > Trading APIs |
| Client code | Your mStock login ID |
| Password | Your mStock login password |
| TOTP secret | From Generate TOTP on the same page |

[mStock (Mirae Asset) API documentation](https://tradingapi.mstock.com/)

</details>

<details>
<summary><b>Shoonya (Finvasia)</b></summary>

**Keep ready:** Your Shoonya user ID; Your Shoonya password and OTP, for the daily login

1. **Open Shoonya on the web.** Log in at [trade.shoonya.com](https://trade.shoonya.com/).
2. **Open API Key.** Click your profile (top right) and choose **API Key**.
3. **Set the redirect URL.** As redirect URL paste exactly: `http://127.0.0.1:8810/broker/shoonya/callback` If the page insists on https, use `https://127.0.0.1` and follow the note under the form in the app after you log in.
4. **Copy the keys.** Copy the **Client ID** and the **Secret code**.
5. **Paste, save, log in.** Paste the two values in the app and press **Save & log in**. Shoonya's own login page opens; log in there. You come back to Trade Easy and the prices start. Shoonya asks for this login **once every day**: just press the blue **Log in** button at the top.

**What goes in which box**

| Box | Where it comes from |
|---|---|
| User ID | Your Shoonya login ID |
| Client ID | From API Key in your profile menu |
| Secret code | On the same page |

[Shoonya (Finvasia) API documentation](https://www.shoonya.com/api-documentation)

</details>

<details>
<summary><b>Flattrade</b></summary>

**Keep ready:** Your Flattrade client ID; Your Flattrade password and TOTP, for the daily login; Your internet IP address (Flattrade asks for it)

1. **Open Wall.** Log in at [wall.flattrade.in](https://wall.flattrade.in/). In the top menu choose **Pi** → **API (v2)**.
2. **Create a new API key.** Press **Create new API key**. Flattrade asks for your IP address: search “what is my IP” and type the number you see. As **Redirect URL** paste exactly: `http://127.0.0.1:8810/broker/flattrade/callback`
3. **Wait for approval.** The key first shows **Pending**. Come back when it says approved.
4. **Copy the keys.** Press the eye icon and copy the **API key** and the **API secret**.
5. **Paste, save, log in.** Paste the two values in the app and press **Save & log in**. Flattrade's own login page opens; log in there. You come back to Trade Easy and the prices start. Flattrade asks for this login **once every day**: just press the blue **Log in** button at the top.

**What goes in which box**

| Box | Where it comes from |
|---|---|
| Client ID | Your Flattrade login ID, for example FT012345 |
| API key | From Pi > API on Wall |
| API secret | Press the eye icon next to the key |

[Flattrade API documentation](https://pi.flattrade.in/docs)

</details>

<details>
<summary><b>Paytm Money</b></summary>

**Keep ready:** Your Paytm Money login, for the daily login

1. **Open the developer site.** Go to [developer.paytmmoney.com](https://developer.paytmmoney.com/) and log in with your Paytm Money account.
2. **Create an app.** Press **Create New App**. Choose **Trading API** and also **Live Broadcast API**.
3. **Fill in the form.** Type any name. As **Redirect URL** paste exactly: `http://127.0.0.1:8810/broker/paytm/callback` Leave the postback URL empty.
4. **Copy the two keys.** When the app says **Active**, open **My Apps** and copy the **API key** and **API secret**.
5. **Paste, save, log in.** Paste the two values in the app and press **Save & log in**. Paytm Money's own login page opens; log in there. You come back to Trade Easy and the prices start. Paytm Money asks for this login **once every day**: just press the blue **Log in** button at the top.

**What goes in which box**

| Box | Where it comes from |
|---|---|
| API key | From My Apps on developer.paytmmoney.com |
| API secret | On the same page |

[Paytm Money API documentation](https://developer.paytmmoney.com/docs/)

</details>

### Are my keys safe?
- They are stored only on your computer, in `data/settings.json`. The page never shows them again.
- They are sent to one place: your own broker. There is no Trade Easy server.
- The `data` folder is listed in `.gitignore`, so Git leaves it out if you publish your copy. If you share the folder or a ZIP of it yourself, **delete `data/settings.json` first** (and `data/secrets.json` if you used an older version).
- Trade Easy only reads prices. It contains no code that places orders.
- You can remove a broker's keys, or go back to free data, from the same panel at any time.

## What's inside

![Smart Money with a sector clicked: the list of its stocks beside the sector column](docs/sector-click.jpg)

- **Smart Money:** every F&O stock's move since the open, the waterfall of strongest and weakest stocks, sector chips,
  live tiles, and smart-money structure (break of structure, order blocks, fair-value gaps, liquidity sweeps).
- **Smart Money Replay:** pick any saved day and replay the tape minute by minute (Play, speed 1-8x, time slider).
  The 5-minute history grows every evening while the dashboard runs.
- **Sector Map:** which sectors are beating Nifty today, this week and this month; drill into a sector and its stocks.
- **Charts:** 1-minute to daily candles with the smart-money layers. Stock charts open on the daily view;
  press **Show swing trades & risk:reward** to see the swing rules' past signals with their stop and target boxes.
- **Research note under every stock chart:** what the company does in plain words, results for the last quarters
  (from NSE filings), valuation against its sector, peers, which parts of the economy move it, and a strengths /
  weaknesses list built from the numbers.
- **Swing Lab:** a backtest of 23 swing strategies on 5 years of daily data **that you run yourself**, a radar of
  stocks whose pattern is forming, and what kind of stocks the rules worked best in, on your data.

![Swing Lab: backtest results and the radar of forming patterns](docs/swing-lab.jpg)

## Install (once)
You need **Python 3.10 or newer** ([python.org/downloads](https://www.python.org/downloads/); on Windows tick
"Add Python to PATH").

**Mac / Linux**
```bash
git clone https://github.com/lakshya2901/trading-tools.git   # private repository
cd trading-tools/market-lab
bash install.sh
```

**Windows:** download the repository as ZIP (green *Code* button, *Download ZIP*), unzip it, and double-click
`install.bat`.

The installer creates a private Python environment inside the folder, installs four libraries (numpy, pandas,
tzdata, websocket-client), downloads about 5 years of daily prices for ~520 NSE stocks and indices, and runs the
backtest. It takes 10-20 minutes the first time.

## Run
- Mac / Linux: `bash run.sh`
- Windows: double-click `run.bat`

Then open **http://localhost:8810** (it opens by itself). Keep the window running while you use it.
Refresh the data and backtest any time with `.venv/bin/python -m lab.setup` (Windows: `.venv\Scripts\python -m lab.setup`).

## Data sources
NSE's public website (index members, quotes, company filings), Yahoo Finance (price history), Google News RSS
(headlines) and Wikipedia (company summaries), each fetched politely from your own computer for your own use. Optional: market data from your own broker, with **your own** keys (see Live prices above). The public NSE instrument list comes from Upstox's or Zerodha's published file. Check each source's terms before using the data for anything else.

## Updating from an older version
1. Close the running Trade Easy window, then download the new ZIP and extract it.
2. Copy your old `data` folder into the new folder. This keeps your history, backtest and saved keys; Angel One keys from the older version keep working.
3. Run `install.bat` (Windows) or `bash install.sh` (Mac) once, then start it as usual.

## License
MIT. See [LICENSE](LICENSE).

## Credits

Trade Easy is built on the open-source [market-lab](https://github.com/heysanjeevv/market-lab) by heysanjeevv (MIT licence, original notice kept in `LICENSE`), extended with sector rotation across all listed stocks, news scoring and forecasts, volume surges and an order-flow ranking toggle.

© 2026 Made with love by Lakshya Babel
