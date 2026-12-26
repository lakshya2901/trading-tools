'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { loadDotEnv, saveDotEnvKeyValues } = require('../config/env');
const { loadDefaultConfig } = require('../config/defaults');
const { getMarketStatus } = require('../market/hours');
const { TredyeClient } = require('../tredye/client');
const { UpstoxClient, normalizeBearerToken, decodeJwtClaims } = require('../upstox/client');
const { ZerodhaMcpClient } = require('../zerodha/mcp-client');
const { AngelClient } = require('../angel/client');
const { SahiClient } = require('../sahi/client');
// which option to buy for a listed stock, and today's volume profile behind one of its checks
const { pickOption } = require('../engine/option-pick');
const { volumeProfile } = require('../engine/volume-profile');
const { scoreAndRankUniverse, trailingRangePct } = require('../engine/flow');
const { locateActionableOB } = require('../engine/orderblocks');
const { compactIntradayPath } = require('../engine/intraday-path');
const { LivePathTracker, sessionDay, sessionLive, sessionCloseMs, istDay } = require('../engine/live-path');
const { tapeFlowStats } = require('../engine/tape-flow');
const { dailyOiSeries, stockOi } = require('../engine/oi-buildup');
const { QUIET_SEC, tradeAgeSec } = require('../engine/feed-health');
const {
  buildOrderBlockRealData,
  getDirectionalFlowMetrics,
  computeSetupScore,
  compareOrderBlockCandidates,
} = require('../engine/orderblock-ranking');
const { SignalEngine } = require('../engine/signals');
const { createOutcomeSeed, advanceOutcome, buildEdgeReport } = require('../engine/outcomes');
const { FlowStore } = require('../store/db');
const { createDashboardServer } = require('../server/server');
const { createSampleDataset } = require('../../data/sample-fixture');
// name + sector of each F&O stock, for a stock list built from the broker (which has neither)
const FNO_STOCKS = require('../market/fno-sectors.json');
// the name Groww uses in its page addresses (groww.in/stocks/<name>), for the Cmd+click shortcut; built by scripts/refresh-groww-pages.js
const GROWW_PAGES = require('../market/groww-pages.json');
// the page name Angel One uses (angelone.in/stocks/<name>), checked page by page; built by `python -m sx.angelpage seed` in Trade Easy
const ANGEL_PAGES = require('../market/angel-pages.json');
const { printDryRunSummary } = require('./dry-run-printer');
// Sahi's numeric id for a stock, for the Cmd+click shortcut when Sahi is the chosen broker (web.sahi.com/trade?instrument_id=<id>)
const sahi = require('../sahi');

class TredyeFlowService {
  constructor(options = {}) {
    const dataBaseDir = options.dbPath ? path.dirname(options.dbPath) : path.join(process.cwd(), 'data');
    this.envFile =
      options.envPath ||
      (options.dbPath ? path.join(dataBaseDir, '.env') : path.join(process.cwd(), '.env'));
    this.persistProcessEnv = !options.envPath && !options.dbPath;
    this.demoMode = Boolean(options.demo);
    if (!this.demoMode || options.envPath) {
      loadDotEnv(this.envFile);
    }
    this.port = Number(options.port || process.env.PORT || 4600);
    this.dashboardUrl = `http://localhost:${this.port}`;
    this.dryRun = Boolean(options.dryRun);
    // clock for market-hours decisions (injectable for tests)
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();

    this.store = new FlowStore(options.dbPath);
    const baseCfg = loadDefaultConfig();
    const savedCfg = this.store.getSavedSettings();
    this.config = { ...baseCfg, ...(savedCfg || {}) };

    this.client = new TredyeClient();
    this.upstox = new UpstoxClient(options.upstox);
    this.zerodhaMcp = new ZerodhaMcpClient(
      options.zerodhaMcp ||
        (options.dbPath
          ? {
              accessToken: '',
              tokenFile: path.join(dataBaseDir, 'zerodha-mcp-token.json'),
              instrumentsFile: path.join(dataBaseDir, 'zerodha-instruments-map.json'),
            }
          : undefined)
    );
    this.angel = new AngelClient(
      options.angel ||
        (options.dbPath
          ? {
              apiKey: '',
              clientCode: '',
              mpin: '',
              totpSecret: '',
              sessionFile: path.join(dataBaseDir, 'angel-session.json'),
              instrumentsFile: path.join(dataBaseDir, 'angel-instruments-map.json'),
            }
          : undefined)
    );
    // Sahi: the same kind of feed, from Sahi's API (key saved on the Settings page)
    this.sahi = new SahiClient(options.sahiClient || (options.dbPath ? { dataDir: dataBaseDir } : undefined));
    const envProvider = String(process.env.MARKET_DATA_PROVIDER || '').trim().toLowerCase();
    const requestedProvider = String(
      options.marketProvider || envProvider || savedCfg?.marketProvider || ''
    )
      .trim()
      .toLowerCase();
    if (this.demoMode && !options.marketProvider) {
      this.marketProvider = 'upstox';
    } else if (requestedProvider === 'sahi') {
      this.marketProvider = 'sahi';
    } else if (requestedProvider === 'angel' || requestedProvider === 'angelone' || requestedProvider === 'angel_one') {
      this.marketProvider = 'angel';
    } else if (
      requestedProvider === 'zerodha_mcp' ||
      requestedProvider === 'zerodha-mcp' ||
      requestedProvider === 'zerodha'
    ) {
      this.marketProvider = 'zerodha_mcp';
    } else if (requestedProvider === 'upstox') {
      this.marketProvider = 'upstox';
    } else if (!this.upstox.isConnected() && this.zerodhaMcp.isConnected()) {
      this.marketProvider = 'zerodha_mcp';
    } else {
      this.marketProvider = 'upstox';
    }
    this.signals = new SignalEngine({ db: this.store });

    this.state = {
      sourceMode: this.client.hasCredentials() && !this.demoMode ? 'LIVE' : 'DEMO_REPLAY',
      authStatus: this.client.hasCredentials() ? 'CONFIGURED' : 'DEMO_NO_CREDENTIALS',
      lastError: null,
      lastPollAt: null,
      nextPollAt: null,
      pollCount: 0,
      orderflowMeta: { open: false, asof: null, sources: [] },
      // where the stock list comes from: TREDYE, TREDYE_SNAPSHOT (a copy saved on an earlier day),
      // BROKER (the connected broker's F&O list) or SAMPLE; the note says why when it is not TREDYE
      universeSource: null,
      universeNote: null,
      stocksBySymbol: new Map(),
      detailBySymbol: new Map(),
      flowBySymbol: {},
      obBySymbol: new Map(),
      topBull: [],
      topBear: [],
      allRanked: [],
      sectors: [],
    };

    this.broadcast = () => {};
    this.pollTimer = null;
    this.isPolling = false;
    this.upstoxTickTimer = null;
    this.pendingUpstoxTicks = {};
    // today's real candles per stock, from live Upstox ticks + a once-a-day intraday backfill,
    // saved beside the database so a restart does not re-fetch the day
    this.livePaths = new LivePathTracker({ intervalMin: 1 }); // 1-minute tape; 3- and 5-minute views derive from it
    this.optionChains = new Map(); // sym -> { chain, at, err }: the option chain behind each listed stock's option pick
    this.optTop = []; // the stocks the chain lists (top 20 a side, bull / bear interleaved): their chains are kept fresh
    this.optLtp = new Map(); // the price the page shows for each of them (the strikes are centred on it)
    this.vpCache = new Map();
    this.seedingLivePaths = false;
    this.seedRetryAt = 0;
    this.livePathsDir = path.join(options.dbPath ? path.dirname(options.dbPath) : path.join(process.cwd(), 'data'), 'live-candles');
    this.livePathsSavedAt = 0;
    this.loadLivePaths();
    // prior-session OI per futures contract (Upstox daily candles), fetched once per session
    this.futOiDir = path.join(path.dirname(this.livePathsDir), 'futures-oi');
    // week-by-week edge of each order-block rule (scripts/backtest-ob.js --trend), for /edge
    this.ruleTrendFile = path.join(path.dirname(this.livePathsDir), 'ob-rule-trend.json');
    this.ruleTrendRunAt = 0;
    this.ruleTrendRunning = false;
    this.futOi = { day: null, byKey: {}, at: {} };
    this.seedingFutOi = false;
    this.loadFuturesOi();
  }

  futOiFile(day = sessionDay(Date.now())) {
    return path.join(this.futOiDir, `${day}.json`);
  }

  loadFuturesOi() {
    const day = sessionDay(Date.now());
    if (this.futOi.day === day) return;
    this.futOi = { day, byKey: {}, at: {} };
    try {
      const file = this.futOiFile(day);
      if (fs.existsSync(file)) {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (raw && raw.day === day && raw.byKey) this.futOi = { day, byKey: raw.byKey, at: raw.at || {} };
      }
    } catch {
      // refetch
    }
  }

  saveFuturesOi() {
    try {
      fs.mkdirSync(this.futOiDir, { recursive: true });
      const file = this.futOiFile(this.futOi.day);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.futOi));
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      // keep it in memory
    }
  }

  getBrokerClient() {
    if (this.marketProvider === 'angel') return this.angel;
    if (this.marketProvider === 'sahi') return this.sahi;
    return this.marketProvider === 'zerodha_mcp' ? this.zerodhaMcp : this.upstox;
  }

  _brokerSourceTags() {
    if (this.marketProvider === 'angel') {
      return { live: 'ANGEL_LIVE', fut: 'ANGEL_FUT', aggr: 'ANGEL_AGGRESSOR', tape: 'ANGEL_TAPE' };
    }
    if (this.marketProvider === 'sahi') {
      return { live: 'SAHI_LIVE', fut: 'SAHI_FUT', aggr: 'SAHI_AGGRESSOR', tape: 'SAHI_TAPE' };
    }
    if (this.marketProvider === 'zerodha_mcp') {
      return {
        live: 'ZERODHA_MCP_LIVE',
        fut: 'ZERODHA_MCP_FUT',
        aggr: 'ZERODHA_MCP_AGGRESSOR',
        tape: 'ZERODHA_MCP_TAPE',
      };
    }
    return {
      live: 'UPSTOX_LIVE',
      fut: 'UPSTOX_FUT',
      aggr: 'UPSTOX_AGGRESSOR',
      tape: 'UPSTOX_TAPE',
    };
  }

  isLiveSourceMode(mode = this.state.sourceMode) {
    return mode === 'LIVE' || mode === 'UPSTOX_LIVE' || mode === 'ZERODHA_MCP_LIVE' || mode === 'ANGEL_LIVE' || mode === 'SAHI_LIVE';
  }

  /**
   * Daily OI history for each stock's near + next-month futures, so live OI can be compared with the
   * previous session's close. One request per contract (about 3 weeks of daily candles), once per
   * session, one at a time ~4 a second, never alongside the tape backfill; a 429 pauses for 2 minutes.
   * After the close it is fetched again (hourly) until the session's own official close OI appears.
   */
  async seedFuturesOi(symbols) {
    const broker = this.getBrokerClient();
    if (this.seedingFutOi || this.seedingLivePaths || !broker?.isConnected() || Date.now() < this.seedRetryAt) return;
    if (broker.provider === 'sahi') return; // Sahi's quotes carry yesterday's OI, so the build-up needs no daily history
    this.loadFuturesOi();
    const day = this.futOi.day;
    const from = new Date(Date.parse(`${day}T00:00:00Z`) - 21 * 86400000).toISOString().slice(0, 10);
    const now = Date.now();
    const closed = !sessionLive(now);
    const todo = [];
    for (const sym of symbols) {
      for (const f of broker.activeFutures(sym, now)) {
        const s = this.futOi.byKey[f.key];
        const awaitingClose = closed && s && !s.some(r => r.d === day) && now - (this.futOi.at[f.key] || 0) > 3600000;
        if (!s || awaitingClose) todo.push(f.key);
      }
    }
    if (!todo.length) return;
    this.seedingFutOi = true;
    let n = 0;
    try {
      for (const key of todo) {
        try {
          const candles = await broker.fetchDailyCandlesByKey(key, from, day);
          // the session's own close OI only counts once the session is over (never a partial day)
          this.futOi.byKey[key] = dailyOiSeries(candles || []).filter(r => closed || r.d !== day);
          this.futOi.at[key] = Date.now();
          if (++n % 25 === 0) this.saveFuturesOi();
        } catch (err) {
          if (err.status === 429 || err.status === 401) {
            this.seedRetryAt = Date.now() + 120000;
            break;
          }
        }
        await new Promise(r => setTimeout(r, broker.provider === 'zerodha_mcp' || broker.provider === 'angel' || broker.provider === 'sahi' ? 380 : 250));
      }
    } finally {
      this.seedingFutOi = false;
      if (n) this.saveFuturesOi();
    }
  }

  /**
   * Live OI change and build-up from each stock's futures (near + next month): current OI from the
   * feed (or the session's daily close OI once it is over) against the previous session's close.
   * Replaces the Tredye feed's OI change and build-up, which are only as fresh as that feed; when
   * neither is current, those stale values are dropped. Returns how many stocks have live OI.
   */
  applyLiveOi(stocks) {
    this.loadFuturesOi();
    const broker = this.getBrokerClient();
    const tags = this._brokerSourceTags();
    const now = Date.now();
    const day = this.futOi.day;
    const asof = this.state.orderflowMeta?.asof ? this.state.orderflowMeta.asof * 1000 : 0;
    const tredyeCurrent = Boolean(asof) && istDay(asof) === day;
    let n = 0;
    for (const s of stocks) {
      const contracts = broker?.activeFutures?.(s.symbol, now) || [];
      const live = contracts.length ? broker.liveFuturesOi(s.symbol, now) : null;
      const v = stockOi({ contracts, seriesByKey: this.futOi.byKey, live, day, priceChgPct: s.chg_pct });
      if (v) {
        s.doi = v.oiChgPct;
        s.buildup = v.buildup;
        s.fut_oi = v.oi;
        s.fut_prev_oi = v.prevOi;
        s.fut_oi_kind = v.src;
        s.oi_src = tags.fut;
        n++;
      } else if (s.oi_src === 'UPSTOX_FUT' || s.oi_src === 'ZERODHA_MCP_FUT' || !tredyeCurrent) {
        // never mix: a stock that lost its live answer, or a stale Tredye value, shows no OI
        s.doi = null;
        s.buildup = null;
        s.fut_oi = null;
        s.fut_prev_oi = null;
        s.oi_src = null;
      }
    }
    this.state.oiLive = n;
    return n;
  }

  livePathsFile(nowMs = Date.now()) {
    return path.join(this.livePathsDir, `${sessionDay(nowMs)}.json`);
  }

  loadLivePaths() {
    try {
      const file = this.livePathsFile();
      if (fs.existsSync(file)) this.livePaths.restore(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
      // a corrupt or old file just means a fresh backfill
    }
  }

  /** Writes today's candles at most once a minute (and only when they changed). */
  saveLivePaths(force = false) {
    if (!this.livePaths.dirty || (!force && Date.now() - this.livePathsSavedAt < 60000)) return;
    try {
      fs.mkdirSync(this.livePathsDir, { recursive: true });
      const file = this.livePathsFile();
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.livePaths.toJSON()));
      fs.renameSync(`${file}.tmp`, file);
      this.livePaths.dirty = false;
      this.livePathsSavedAt = Date.now();
    } catch {
      // keep running from memory
    }
  }

  /**
   * Backfill / refresh the current session's 1-minute candles (see sessionDay: today while it trades,
   * else the last trading session) for every stock that needs it: never fetched this session, not
   * refreshed for 15 minutes while it trades (live ticks arrive with gaps), or not refreshed since the
   * close. One Upstox request each, one at a time about 4 a second, in the background. A rate limit
   * (429) stops the run and the next try waits 2 minutes.
   */
  async seedLivePaths(symbols) {
    const broker = this.getBrokerClient();
    if (this.seedingLivePaths || this.seedingFutOi || !broker?.isConnected() || Date.now() < this.seedRetryAt) return;
    const now = Date.now();
    const day = sessionDay(now);
    // the stocks on screen (the chain's top 20 a side) and any the page is waiting on go first
    const first = [...(this.seedPriority || []), ...this.optTop];
    const todo = [...new Set([...first, ...symbols])].filter(s => this.livePaths.needsRefresh(s, now));
    if (!todo.length) return;
    this.seedingLivePaths = true;
    try {
      const done = new Set();
      while (true) {
        // a stock the page asked for while this run was going jumps the queue
        const sym = [...(this.seedPriority || [])].find(x => !done.has(x) && this.livePaths.needsRefresh(x, now)) || todo.find(x => !done.has(x));
        if (!sym) break;
        done.add(sym);
        this.seedPriority?.delete(sym);
        let tries = 0;
        while (true) {
          try {
            // a request that did not throw succeeded; no candles (just after 09:15, or a missing day) is a valid answer
            const candles = await broker.fetchSessionCandles(sym, day, 'minutes', 1);
            this.livePaths.seed(sym, candles || [], now);
            break;
          } catch (err) {
            const pause = (broker.pauses?.candle || 0) - Date.now();
            // a broker that says how long to wait (Sahi, Angel One: seconds) is waited out and the same stock retried
            if (err.status === 429 && pause > 0 && pause < 30000 && tries++ < 5) {
              await new Promise(r => setTimeout(r, pause + 300));
              continue;
            }
            if (err.status === 429 || err.status === 401) {
              this.seedRetryAt = Date.now() + (err.status === 429 && pause > 0 && pause < 30000 ? pause + 1000 : 120000);
              return;
            }
            break; // anything else: leave this stock unseeded; a later run retries it
          }
        }
        await new Promise(r => setTimeout(r, broker.provider === 'zerodha_mcp' || broker.provider === 'angel' || broker.provider === 'sahi' ? 380 : 250));
      }
    } finally {
      this.seedingLivePaths = false;
      this.saveLivePaths(true);
    }
  }

  /** The page is waiting on these stocks' candles: put them at the front of the backfill and start it if it is idle. */
  prioritizeSeed(symbols) {
    this.seedPriority = this.seedPriority || new Set();
    for (const s of symbols) this.seedPriority.add(s);
    if (!this.seedingLivePaths) this.seedLivePaths([...this.seedPriority]).catch(() => {});
  }

  enrichCardItem(stock, flow) {
    const obInfo =
      this.state.obBySymbol.get(stock.symbol) ||
      locateActionableOB(stock, this.state.detailBySymbol.get(stock.symbol), flow);
    this.state.obBySymbol.set(stock.symbol, obInfo);

    const detail = this.state.detailBySymbol.get(stock.symbol);
    const inferredBuildup =
      stock.buildup ||
      ((stock.chg_pct ?? 0) >= 0 && (stock.cvd ?? 0) >= 0
        ? 'LONG BUILD-UP'
        : (stock.chg_pct ?? 0) >= 0
        ? 'SHORT COVERING'
        : (stock.cvd ?? 0) < 0
        ? 'SHORT BUILD-UP'
        : 'LONG UNWINDING');

    return {
      symbol: stock.symbol,
      name: stock.name,
      sector: stock.sector || 'Other',
      sh: stock.sh,
      ltp: stock.ltp,
      prev: stock.prev,
      chgPct: stock.chg_pct,
      vwap: stock.vwap,
      poc: stock.poc,
      val: stock.val,
      vah: stock.vah,
      buyPct: stock.buy_pct,
      buyPctSource: stock.buy_pct_src || (stock.buy_pct !== undefined && stock.buy_pct !== null ? 'TREDYE' : null),
      bookBuyPct: stock.book_buy_pct ?? null,
      cvd: stock.cvd,
      tv: stock.tv ?? null,
      buildup: String(inferredBuildup).toUpperCase(),
      doi: stock.doi ?? null,
      futOi: stock.fut_oi ?? null,
      futPrevOi: stock.fut_prev_oi ?? null,
      futOiKind: stock.fut_oi_kind || null,
      oiSrc: stock.oi_src || null,
      lastTradeAt: stock.ltt || null,
      imb: flow.imb,
      rupeeFlowCr: Number(flow.rupeeFlowCr.toFixed(2)),
      side: flow.side,
      agree: flow.agree,
      totalChecks: flow.n,
      score: flow.score,
      strengthScore: flow.strengthScore,
      rank: flow.rank,
      chgRank: flow.chgRank,
      tag: flow.tag,
      checks: flow.checks,
      primaryOB: obInfo.primaryOB,
      bestBullOB: obInfo.bestBullOB || null,
      bestBearOB: obInfo.bestBearOB || null,
      keyLevels: obInfo.keyLevels || {},
      levels: detail?.levels || stock.levels || [],
      profile: detail?.profile || null,
      referencePlan: obInfo.referencePlan,
      allOBs: obInfo.allOBs,
      summaryOB: stock.ob || null,
    };
  }

  getPublicState() {
    const market = getMarketStatus();
    return {
      sourceMode: this.state.sourceMode,
      authStatus: this.state.authStatus,
      hasCredentials: this.client.hasCredentials(),
      marketProvider: this.marketProvider,
      providerNote: this.providerNote || null,
      broker: this.getBrokerClient().getStatus(),
      upstox: this.upstox.getStatus(),
      zerodhaMcp: this.zerodhaMcp.getStatus(),
      angel: this.angel.getStatus(),
      sahi: this.sahi.getStatus(),
      lastError: this.state.lastError,
      universeSource: this.state.universeSource,
      universeNote: this.state.universeNote,
      lastPollAt: this.state.lastPollAt,
      nextPollAt: this.state.nextPollAt,
      pollCount: this.state.pollCount,
      market,
      alertsPaused: this.state.alertsPaused || null,
      orderflowMeta: this.state.orderflowMeta,
      topBull: this.state.topBull,
      topBear: this.state.topBear,
      universe: this.state.allRanked,
      sectors: this.state.sectors,
      alerts: this.store.listAlerts(50, true),
      config: this.config,
    };
  }

  async getOrderBlockFunnelSnapshot({ sector = 'ALL', side = 'ALL', sort = 'SETUP_SCORE' } = {}) {
    const all = this.state.allRanked || [];
    const secStatsMap = new Map();
    for (const c of all) {
      const sec = String(c.sector || 'OTHER').toUpperCase();
      if (!secStatsMap.has(sec)) {
        secStatsMap.set(sec, { sec, sumChg: 0, adv: 0, n: 0 });
      }
      const st = secStatsMap.get(sec);
      const chg = Number(c.chgPct || 0);
      st.sumChg += chg;
      if (chg > 0 || (chg === 0 && c.side !== 'BEAR')) st.adv += 1;
      st.n += 1;
    }

    const allSectors = [...secStatsMap.values()]
      .map(s => ({
        sec: s.sec,
        chg: Number((s.sumChg / Math.max(1, s.n)).toFixed(2)),
        adv: s.adv,
        n: s.n,
      }))
      .sort((a, b) => b.chg - a.chg);

    const normSector = String(sector || 'ALL').trim().toUpperCase();
    const sectorFiltered =
      normSector && normSector !== 'ALL'
        ? all.filter(c => String(c.sector || 'OTHER').toUpperCase() === normSector)
        : all;

    const rawBulls = [];
    const rawBears = [];
    for (const c of sectorFiltered) {
      const chg = Number(c.chgPct || 0);
      const isBull = chg > 0 || (chg === 0 && c.side !== 'BEAR');
      if (isBull) rawBulls.push(c);
      else rawBears.push(c);
    }

    const counts = {
      all: sectorFiltered.length,
      bull: rawBulls.length,
      bear: rawBears.length,
      universeTotal: all.length,
    };

    rawBulls.sort((a, b) => compareOrderBlockCandidates(a, b, true, sort));
    rawBears.sort((a, b) => compareOrderBlockCandidates(a, b, false, sort));

    const maxContendersPerSide = normSector !== 'ALL' ? Math.min(20, Math.max(3, rawBulls.length)) : 20;
    const maxBearContenders = normSector !== 'ALL' ? Math.min(20, Math.max(3, rawBears.length)) : 20;

    const topBullSyms = rawBulls.slice(0, maxContendersPerSide).map(c => c.symbol);
    const topBearSyms = rawBears.slice(0, maxBearContenders).map(c => c.symbol);
    const chartSymbols = [];
    const maxLen = Math.max(topBullSyms.length, topBearSyms.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < topBullSyms.length) chartSymbols.push(topBullSyms[i]);
      if (i < topBearSyms.length) chartSymbols.push(topBearSyms[i]);
    }
    if (normSector === 'ALL') this.optTop = chartSymbols.slice();
    // Chart candles (5-minute) come from the same live 1-minute tape as the funnel lanes, so a
    // stock's chart and its lane are the same data. Only stocks the tape has not backfilled yet
    // fall back to a per-snapshot broker request (interleaved bull/bear so neither side starves).
    const nowMs = Date.now();
    const candleMap = new Map();
    const needFetch = [];
    for (const sym of chartSymbols) {
      const bars = this.livePaths.isSeeded(sym, nowMs) ? this.livePaths.candles(sym, nowMs, 5) : [];
      if (bars.length >= 2) {
        candleMap.set(sym, bars.map(t => ({ ts: t[0] * 1000, o: t[1], h: t[2], l: t[3], c: t[4], v: t[5] })));
      } else needFetch.push(sym);
    }
    // stocks the tape has not backfilled yet go to the front of the background backfill; their charts appear on the next
    // refresh once they land. (Downloading them here made every page refresh wait, and its repeated requests used up the
    // broker's candle allowance, so the backfill itself kept being refused.)
    if (needFetch.length > 0 && this.getBrokerClient()?.isConnected()) this.prioritizeSeed(needFetch);


    const marketOpenNow = Boolean(getMarketStatus(new Date()).open);
    const formatStock = (c, idx, total, isBull) => {
      const ltp = Number(c.ltp || 100);
      let chg = Number(c.chgPct || 0);
      if (isBull && chg <= 0) chg = 0.08;
      if (!isBull && chg >= 0) chg = -0.08;

      const prev = Number(c.prev || ltp / (1 + chg / 100));
      const cp = Number((ltp - prev).toFixed(2));
      const frac = total > 1 ? idx / (total - 1) : 0;
      const p = isBull
        ? Number((0.999 - frac * 0.495).toFixed(4))
        : Number((0.001 + frac * 0.495).toFixed(4));

      const w = Number(Math.max(0.55, Math.min(4.2, 0.7 + Math.abs(Number(c.rupeeFlowCr || 1)) / 22)).toFixed(3));
      const maxTop = isBull ? Math.min(20, maxContendersPerSide) : Math.min(20, maxBearContenders);
      const isTop = idx < maxTop;

      const dirFlow = getDirectionalFlowMetrics(c, isBull);
      if (isTop) this.optLtp.set(c.symbol, ltp);
      const inst = this.getBrokerClient()?.instrumentBySymbol?.get(c.symbol);
      const item = {
        s: c.symbol,
        n: c.name || c.symbol,
        et: inst?.exchangeToken || null,
        isin: inst?.isin || null,
        gw: GROWW_PAGES[c.symbol] || null,
        ag: ANGEL_PAGES[c.symbol] || null,
        sh: sahi.idFor(c.symbol),
        sec: String(c.sector || 'OTHER').toUpperCase(),
        g: isBull ? 'bull' : 'bear',
        c: Number(chg.toFixed(2)),
        cp,
        p,
        o: Number(prev.toFixed(2)),
        l: Number(ltp.toFixed(2)),
        top: isTop,
        fo: true,
        w,
        bu: c.buildup || (isBull ? 'LONG BUILD-UP' : 'SHORT BUILD-UP'),
        flowSide: c.side || (isBull ? 'BULL' : 'BEAR'),
        flowAgree: dirFlow.agreeInDir,
        flowTotal: dirFlow.total,
        flowCr: Number(c.rupeeFlowCr || 0),
        strengthScore: dirFlow.strengthInDir,
        setupScore: computeSetupScore(c, isBull),
        obStr: Number(
          (isBull ? c.bestBullOB?.str || c.primaryOB?.str : c.bestBearOB?.str || c.primaryOB?.str) || 1.5
        ),
      };

      // real intraday path for this stock's funnel lane (every stock, not just the top picks)
      // (today's session only: a stale shard's candles from another day are never drawn as today)
      const lanePath = compactIntradayPath(this.livePaths.candles(c.symbol, Date.now(), 3), c.prev || prev, 3, { day: sessionDay(Date.now()) });
      if (lanePath) item.q = lanePath;
      // real flow fields for the hover readout (the page used to model OI and Δ)
      // a missing value stays null (Number(null) is 0, which would read as a real "+0.0%")
      const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
      item.f = {
        vw: num(c.vwap),
        poc: num(c.poc),
        bp: num(c.buyPct),
        oi: num(c.doi),
        oiN: num(c.futOi),
        oiP: num(c.futPrevOi),
        oiK: c.futOiKind || null,
        imb: num(c.imb),
        cvd: num(c.cvd),
        // seconds since the stock last traded (null while closed): the page flags a quiet stock
        la: tradeAgeSec(c.lastTradeAt, Date.now(), marketOpenNow),
      };

      // today's volume profile (POC, value area, POC drift over the last hour), from the 1-minute tape
      const vp = this.volumeProfileOf(c.symbol, ltp);
      // (named `prof`: the page keeps its own drawn profile on each stock as `vp`)
      if (vp) item.prof = { poc: vp.poc, vah: vp.vah, val: vp.val, pos: vp.pos, sh: vp.pocShiftPct };

      if (isTop && candleMap.has(c.symbol)) {
        const quoteDate = this.state.stocksBySymbol.get(c.symbol)?.quoteDate || '';
        const realX = buildOrderBlockRealData(candleMap.get(c.symbol), {
          isBull,
          ltp,
          prevClose: prev,
          quoteDate,
        });
        if (realX) {
          item.x = realX;
          // aggressor (trade-side) volume by price for the tile's buy/sell split; absent until
          // the live feed has classified volume for this symbol today
          const ag = this.getBrokerClient()?.aggressor?.profile?.(c.symbol, { bins: 48 });
          if (ag) item.x.a = ag;
          // the option to buy, for this expiry and the next, priced at this stock's own stop and first target
          const ops = [];
          for (const slot of ['near', 'next']) {
            const oc = this.optionChains.get(`${c.symbol}|${slot}`);
            if (!oc?.chain || oc.chain.day !== sessionDay(nowMs)) continue;
            try {
              const op = pickOption(
                {
                  isBull,
                  ltp,
                  stop: realX.sl,
                  target: realX.t?.[0],
                  setupScore: item.setupScore,
                  buildup: Number.isFinite(Number(c.futOi)) && c.futOi !== null ? c.buildup || null : null,
                  vp,
                },
                oc.chain,
                nowMs
              );
              if (op) ops.push({ ...op, slot });
            } catch {
              // a chain the pick cannot read leaves that expiry without an option line
            }
          }
          if (ops.length) {
            item.ops = ops;
            // the one the chip shows: tradeable first, then the better reward, then the later expiry (it decays slower)
            item.op = [...ops].sort((a, b) => (b.trade - a.trade) || ((b.rr ?? -9) - (a.rr ?? -9)) || (a.slot === 'next' ? -1 : 1))[0];
          }
        }
      }

      return item;
    };

    const bullItems = rawBulls.map((c, i) => formatStock(c, i, rawBulls.length, true));
    const bearItems = rawBears.map((c, i) => formatStock(c, i, rawBears.length, false));
    const stocksOut = [...bullItems, ...bearItems];

    const activeSecNames = new Set(stocksOut.map(s => s.sec));
    const activeSectors = allSectors.filter(s => activeSecNames.has(s.sec));

    const nowIst = new Date(Date.now() + 5.5 * 3600 * 1000);
    const hh = String(nowIst.getUTCHours()).padStart(2, '0');
    const mm = String(nowIst.getUTCMinutes()).padStart(2, '0');
    const ss = String(nowIst.getUTCSeconds()).padStart(2, '0');
    // Minutes of session the funnel's time axis spans: from the clock while NSE is open (09:15 → now),
    // the whole session otherwise. It used to be counted from the picks' 5-minute candles, so a failed
    // candle fetch made it 375 at 09:52 and stretched a few minutes of data across a full day.
    const nowMin = nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes() + nowIst.getUTCSeconds() / 60;
    const sessionOpen = Boolean(getMarketStatus(new Date()).open);
    const elMinutes = sessionOpen ? Math.min(375, Math.max(3, Math.round(nowMin - (9 * 60 + 15)))) : 375;

    return {
      meta: {
        generated_at_ist: new Date().toISOString(),
        // a stock with no trade for this long gets a "no trade" badge
        quietSec: QUIET_SEC,
        universe: {
          total_stocks: stocksOut.length,
          priced: stocksOut.length,
          bullish: bullItems.length,
          bearish: bearItems.length,
          mosaic_cells: stocksOut.filter(s => s.top).length,
          real_charts: candleMap.size,
          // TREDYE / TREDYE_SNAPSHOT / BROKER / SAMPLE, and why when it is not TREDYE
          source: this.state.universeSource,
          note: this.state.universeNote,
        },
        status: 'live',
        clock: `${hh}:${mm}:${ss}`,
        el: elMinutes,
        open: '09:15',
        close: '15:30',
        filter: { sector: normSector, side: String(side || 'ALL').toUpperCase(), sort },
        counts,
        allSectors,
        // when the Tredye order-flow feed last updated (ms): its CVD, OI change and flow signals are
        // only as fresh as this; the page flags them when it is not today
        flowAsof: this.state.orderflowMeta?.asof ? this.state.orderflowMeta.asof * 1000 : null,
        // POC / CVD / buy % behind the flow checks: today's tape when the Tredye feed is stale
        flowSource: this.state.flowSource || 'TREDYE',
        // stocks whose OI change / build-up come from their live futures (near + next month)
        oiLive: this.state.oiLive || 0,
        realLanes: stocksOut.filter(s => s.q).length,
        // the session the lanes and charts show: today while it trades, else the last trading session
        session: sessionDay(Date.now()),
        sessionLive: sessionLive(Date.now()),
      },
      sectors: activeSectors.length ? activeSectors : allSectors,
      stocks: stocksOut,
    };
  }

  async getStockDetail(symbol) {
    const sym = symbol.toUpperCase();
    const stock = this.state.stocksBySymbol.get(sym);
    if (!stock) return null;

    let detail = this.state.detailBySymbol.get(sym);
    if (!detail && this.state.sourceMode === 'LIVE' && stock.sh !== undefined) {
      try {
        const shardData = await this.client.fetchOrderFlowShard(stock.sh);
        if (shardData?.stocks) {
          for (const ds of shardData.stocks) {
            this.state.detailBySymbol.set(ds.symbol, {
              ...ds,
              candle_min: shardData.candle_min || 3,
            });
          }
          detail = this.state.detailBySymbol.get(sym);
        }
      } catch {
        // fallback to summary stock
      }
    }

    const broker = this.getBrokerClient();
    if (broker.isConnected()) {
      try {
        const upCandles = await broker.fetchIntradayCandles(sym, 'minutes', 3);
        if (Array.isArray(upCandles) && upCandles.length > 0) {
          detail = { ...(detail || { symbol: sym }), candles: upCandles, candle_min: 3 };
          this.state.detailBySymbol.set(sym, detail);
        }
      } catch {
        // fallback to existing detail
      }
    }

    const flow = this.state.flowBySymbol[sym];
    const obInfo = locateActionableOB(stock, detail, flow);
    this.state.obBySymbol.set(sym, obInfo);

    return {
      symbol: sym,
      stock,
      detail: detail || null,
      candleMin: detail?.candle_min || 3,
      candles: detail?.candles || [],
      profile: detail?.profile || null,
      levels: detail?.levels || stock.levels || [],
      depth: detail?.depth || stock.depth || null,
      flow,
      obInfo,
    };
  }

  async runPollCycle({ forceDemo = false, manual = false } = {}) {
    if (this.isPolling) return { skipped: true };
    this.isPolling = true;

    try {
      let orderflowData = null;
      let shardResolver = null;
      const useDemo = forceDemo || this.demoMode || !this.client.hasCredentials();
      const broker = this.getBrokerClient();
      const tags = this._brokerSourceTags();
      const keepCurrent = () => ({
        open: this.state.orderflowMeta?.open,
        asof: this.state.orderflowMeta?.asof,
        sources: this.state.orderflowMeta?.sources || [],
        stocks: [...this.state.stocksBySymbol.values()],
      });

      if (!useDemo) {
        let tredyeErr = null;
        try {
          orderflowData = await this.client.fetchOrderFlow();
        } catch (err) {
          tredyeErr = err;
        }
        if (orderflowData && !orderflowData.fromSnapshot) {
          this.state.sourceMode = 'LIVE';
          this.state.authStatus = 'AUTHENTICATED';
          this.state.lastError = null;
          shardResolver = async sh => this.client.fetchOrderFlowShard(sh);
          this.setUniverseSource('TREDYE');
        } else {
          // the cloud order-flow list is unavailable, or all it has is the copy saved on an earlier day. A
          // connected broker lists every F&O stock (each one with live futures), so that is the list;
          // a live Tredye list from earlier polls is kept through a passing error instead.
          const savedDay = orderflowData ? istDay(Number(orderflowData.asof) * 1000) : null;
          // the reason alone ("Not signed in to Tredye (HTTP 401)"), without the error's own advice
          const why = tredyeErr ? String(tredyeErr.message).split(/\.\s/)[0].replace(/\.$/, '') : `only a copy saved on ${savedDay}`;
          if (tredyeErr) {
            this.state.lastError = tredyeErr.message;
            this.state.authStatus = tredyeErr.status === 401 ? 'AUTH_ERROR' : 'NETWORK_ERROR';
          }
          const connected = Boolean(broker?.isConnected());
          const keepTredye = connected && this.state.universeSource === 'TREDYE' && this.state.stocksBySymbol.size > 0;
          const listed = connected && !keepTredye ? await this.brokerUniverse(broker) : [];
          const brokerName = broker === this.angel ? 'Angel One' : broker === this.sahi ? 'Sahi' : broker === this.zerodhaMcp ? 'Zerodha' : 'Upstox';
          if (keepTredye) {
            orderflowData = keepCurrent();
            shardResolver = async () => null;
          } else if (listed.length) {
            orderflowData = {
              open: Boolean(getMarketStatus().open),
              asof: null, // no Tredye values: flow, OI and prices all come from the broker
              sources: [`${brokerName} F&O list, quotes and live tape`],
              stocks: listed,
            };
            shardResolver = async () => null;
            this.state.sourceMode = tags.live;
            this.setUniverseSource('BROKER', `All ${listed.length} F&O stocks from ${brokerName}: the cloud order-flow list is unavailable (${why}).`);
          } else if (orderflowData) {
            // the saved copy, with no broker to list the stocks instead (as before)
            this.state.sourceMode = 'LIVE';
            this.state.authStatus = 'AUTHENTICATED';
            this.state.lastError = null;
            shardResolver = async sh => this.client.fetchOrderFlowShard(sh);
            this.setUniverseSource(
              'TREDYE_SNAPSHOT',
              `Stock list and order-flow values from a copy saved on ${savedDay}: the cloud order-flow list is unavailable. Connect Upstox or Zerodha in Settings for the current F&O list.`
            );
          } else if (this.state.stocksBySymbol.size === 0 && String(process.env.DISABLE_SAMPLE || '').toLowerCase() !== 'true') {
            const sample = createSampleDataset();
            orderflowData = sample.orderflow;
            shardResolver = async sh => sample.shards[sh];
            this.state.sourceMode = 'DEMO_FALLBACK';
            this.setUniverseSource(
              'SAMPLE',
              `Showing ${sample.orderflow.stocks.length} built-in sample stocks: the cloud order-flow list is unavailable (${why})${
                connected ? ` and ${brokerName} has not listed its F&O stocks yet` : ''
              }. Connect Upstox or Zerodha in Settings to load every F&O stock.`
            );
          } else if (connected) {
            // keep the current list for this poll (the broker's instruments may still be loading)
            orderflowData = keepCurrent();
            shardResolver = async () => null;
          } else {
            this.broadcast('state', this.getPublicState());
            return { ok: false, error: why };
          }
        }
      } else {
        const sample = createSampleDataset();
        orderflowData = sample.orderflow;
        shardResolver = async sh => sample.shards[sh];
        this.state.sourceMode = 'DEMO_REPLAY';
        this.state.authStatus = this.client.hasCredentials() ? 'DEMO_FORCED' : 'DEMO_NO_CREDENTIALS';
        this.setUniverseSource('SAMPLE', `Demo: ${sample.orderflow.stocks.length} built-in sample stocks.`);
      }

      const stocks = orderflowData?.stocks || [];
      this.state.orderflowMeta = {
        open: Boolean(orderflowData?.open),
        // a broker-built list has no Tredye timestamp: null keeps every Tredye-dated value off
        asof: orderflowData?.asof === null ? null : orderflowData?.asof || Math.floor(Date.now() / 1000),
        sources: orderflowData?.sources || [],
        totalStocks: stocks.length,
      };

      this.state.stocksBySymbol.clear();
      for (const s of stocks) {
        this.state.stocksBySymbol.set(s.symbol, s);
      }
      if (broker.isConnected() && stocks.length > 0) {
        if (broker === this.zerodhaMcp && !broker.userProfile && typeof broker.refreshProfile === 'function') {
          broker.refreshProfile().catch(() => {});
        }
        try {
          const quotes = await broker.fetchQuotes(stocks.map(s => s.symbol));
          this.mergeUpstoxTicks(quotes);
          // live prices on the built-in sample do not make it a live list
          if (Object.keys(quotes).length > 0 && this.state.universeSource !== 'SAMPLE') {
            this.state.sourceMode = tags.live;
          }
          if (!this.dryRun && !broker.wsConnected) {
            this.ensureUpstoxWebSocket(stocks.map(s => s.symbol)).catch(() => {});
          }
        } catch (err) {
          broker.lastError = err.message;
          // the live feed retries every few seconds on its own: start it anyway, rather than leave the page without prices
          // until the next poll round (minutes apart while NSE is closed)
          if (!this.dryRun && !broker.wsConnected) this.ensureUpstoxWebSocket(stocks.map(s => s.symbol)).catch(() => {});
        }
      }

      // Load intraday shard candles BEFORE scoring so each stock's ATR% is available
      const neededShards = new Set();
      for (const s of stocks) {
        if (s.sh !== undefined && s.sh !== null) {
          neededShards.add(s.sh);
        }
      }

      await Promise.all(
        [...neededShards].map(async sh => {
          try {
            const shardPayload = await shardResolver(sh);
            if (shardPayload && Array.isArray(shardPayload.stocks)) {
              for (const ds of shardPayload.stocks) {
                this.state.detailBySymbol.set(ds.symbol, {
                  ...ds,
                  candle_min: shardPayload.candle_min || 3,
                });
              }
            }
          } catch {
            // continue if single shard fails
          }
        })
      );

      // Today's live candles replace the shard's wherever we have them: the shard can be a stale
      // session (its candles then belong to another day), and order blocks, ATR and outcome
      // tracking must run on today's tape.
      // keep the current session's tape complete: today's while it trades (and refreshed after the
      // close), else the last trading session's, fetched once if it was never saved
      if (broker?.isConnected()) {
        const bullSyms = stocks.filter(s => Number(s.chg_pct || 0) >= 0).sort((a, b) => Math.abs(b.chg_pct || 0) - Math.abs(a.chg_pct || 0)).map(s => s.symbol);
        const bearSyms = stocks.filter(s => Number(s.chg_pct || 0) < 0).sort((a, b) => Math.abs(b.chg_pct || 0) - Math.abs(a.chg_pct || 0)).map(s => s.symbol);
        const syms = [];
        for (let i = 0; i < Math.max(bullSyms.length, bearSyms.length); i++) {
          if (i < bullSyms.length) syms.push(bullSyms[i]);
          if (i < bearSyms.length) syms.push(bearSyms[i]);
        }
        this.seedLivePaths(syms)
          .then(() => this.seedFuturesOi(syms))
          .catch(() => {});
      }
      this.saveLivePaths();
      for (const s of stocks) {
        const live = this.livePaths.candles(s.symbol, Date.now(), 3);
        if (live.length >= 2) {
          const d = this.state.detailBySymbol.get(s.symbol) || { symbol: s.symbol };
          this.state.detailBySymbol.set(s.symbol, { ...d, candles: live, candle_min: 3, candleSource: tags.live });
        }
      }

      this.applyTapeFlow(stocks);
      this.applyLiveOi(stocks);
      this.applyBrokerTurnover(stocks);
      const ranked = scoreAndRankUniverse(stocks, this.buildScoreOptions());
      this.state.flowBySymbol = ranked.bySymbol;
      this.state.sectors = ranked.sectors;

      this.state.obBySymbol.clear();
      const topCandidates = [];

      const topBullCards = ranked.topBull.map(({ stock, flow }) => {
        const card = this.enrichCardItem(stock, flow);
        topCandidates.push({ stock, flow, obInfo: this.state.obBySymbol.get(stock.symbol) });
        return card;
      });

      const topBearCards = ranked.topBear.map(({ stock, flow }) => {
        const card = this.enrichCardItem(stock, flow);
        topCandidates.push({ stock, flow, obInfo: this.state.obBySymbol.get(stock.symbol) });
        return card;
      });

      this.state.topBull = topBullCards;
      this.state.topBear = topBearCards;
      this.state.allRanked = ranked.rankedStocks.map(({ stock, flow }) => this.enrichCardItem(stock, flow));
      const intervalMs = Math.max(15, Number(this.config.pollIntervalSec || 60)) * 1000;
      this.state.lastPollAt = Date.now();
      this.state.nextPollAt = Date.now() + intervalMs;
      this.state.pollCount += 1;

      // Live alerts only while NSE is open. Polling may continue outside hours (pollAlways) to keep
      // the dashboard fresh, but pre-open, after-close, weekend and holiday data is stale: an alert
      // from it cannot be acted on, and it would also build confirmPolls streaks that fire the
      // moment the market opens. Demo / replay data is exempt so the demo works at any hour.
      const isLiveData = this.isLiveSourceMode();
      const marketOpen = Boolean(getMarketStatus(new Date(this.now())).open);
      const alertsAllowed = !isLiveData || marketOpen;
      this.state.alertsPaused = alertsAllowed ? null : 'MARKET_CLOSED';

      // keep every live in-session poll's flow state for future flow + order-block backtests
      if (isLiveData && marketOpen) {
        try {
          this.recordFlowSnapshot(stocks);
        } catch (err) {
          this.state.lastSnapshotError = err.message;
        }
      }

      let warmupAlerts = [];
      if (alertsAllowed && this.state.sourceMode !== 'LIVE' && this.state.pollCount === 1 && this.store.listAlerts(5).length === 0) {
        warmupAlerts = this.signals.evaluatePoll(
          {
            candidates: topCandidates,
            bySymbol: this.state.flowBySymbol,
            stocksBySymbol: this.state.stocksBySymbol,
            obBySymbol: this.state.obBySymbol,
          },
          this.config,
          Date.now() - 65000
        );
      }

      const newAlerts = alertsAllowed
        ? this.signals.evaluatePoll(
            {
              candidates: topCandidates,
              bySymbol: this.state.flowBySymbol,
              stocksBySymbol: this.state.stocksBySymbol,
              obBySymbol: this.state.obBySymbol,
            },
            this.config,
            Date.now()
          )
        : [];

      const allTriggered = [...warmupAlerts, ...newAlerts];
      const savedAlerts = [];

      for (const alert of allTriggered) {
        alert.sector = alert.sector || this.state.stocksBySymbol.get(alert.symbol)?.sector || null;
        alert.sourceMode = this.state.sourceMode;
        const id = this.store.insertAlert(alert);
        const stored = { ...alert, id, reviewed: false };
        savedAlerts.push(stored);

        // Outcome tracking only for live data — demo replays would pollute the edge stats —
        // and only while the market is open: an alert raised pre-open, after the close or on
        // a holiday has no tradable entry price.
        if (isLiveData && marketOpen) {
          const seed = createOutcomeSeed(id, alert, this.state.sourceMode);
          if (seed) this.store.insertOutcome(seed);
        }

        if (!this.dryRun) {
          this.broadcast('alert', stored);
        }
      }

      try {
        this.updateAlertOutcomes();
      } catch (err) {
        this.state.lastOutcomeError = err.message;
      }

      this.broadcast('state', this.getPublicState());
      return {
        ok: true,
        sourceMode: this.state.sourceMode,
        alertsTriggered: savedAlerts.length,
        alerts: savedAlerts,
      };
    } finally {
      this.isPolling = false;
    }
  }

  recordFlowSnapshot(stocks = []) {
    const ts = this.now();
    const round = (v, d = 2) => (Number.isFinite(Number(v)) ? Number(Number(v).toFixed(d)) : null);
    const rows = [];
    for (const s of stocks) {
      const f = this.state.flowBySymbol?.[s.symbol];
      if (!f) continue;
      rows.push([
        s.symbol, round(s.ltp), round(s.chg_pct), round(s.vwap), round(s.buy_pct, 1),
        f.side || null, f.agree ?? null, f.n ?? null, f.strengthScore ?? null, round(f.rupeeFlowCr), round(f.imb, 1),
      ]);
    }
    if (!rows.length) return;
    const sessionDate = new Date(ts + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    this.store.insertFlowSnapshot(ts, sessionDate, rows);
  }

  updateConfig(partial) {
    const clean = {};
    // a number rule must be a number: clamp it into range, or refuse the whole save (400) rather
    // than store NaN, which would break ranking and the poll loop
    const num = (key, lo, hi) => {
      if (partial[key] === undefined) return;
      const n = typeof partial[key] === 'string' && !partial[key].trim() ? NaN : Number(partial[key]);
      if (partial[key] === null || !Number.isFinite(n)) {
        throw Object.assign(new Error(`${key} must be a number`), { status: 400 });
      }
      clean[key] = Math.max(lo, Math.min(hi, n));
    };
    num('topN', 1, 15);
    num('pollIntervalSec', 15, 300);
    if (partial.pollAlways !== undefined) clean.pollAlways = Boolean(partial.pollAlways);
    num('minAgree', 1, 5);
    num('confirmPolls', 1, 5);
    num('obProximityPct', 0.05, 5);
    num('cooldownMinutes', 1, 240);
    num('minPrice', 0, Infinity);
    if (Array.isArray(partial.sectors)) clean.sectors = partial.sectors.map(s => String(s).trim()).filter(Boolean);
    if (Array.isArray(partial.watchlist)) clean.watchlist = partial.watchlist.map(s => String(s).trim().toUpperCase()).filter(Boolean);
    if (Array.isArray(partial.ignoreSymbols)) clean.ignoreSymbols = partial.ignoreSymbols.map(s => String(s).trim().toUpperCase()).filter(Boolean);
    if (partial.soundOnInZone !== undefined) clean.soundOnInZone = Boolean(partial.soundOnInZone);
    if (partial.soundOnApproach !== undefined) clean.soundOnApproach = Boolean(partial.soundOnApproach);

    this.config = { ...this.config, ...clean };
    this.store.saveSettings(this.config);
    if (this.pollTimer && clean.pollIntervalSec !== undefined) {
      this.startPollLoop();
    }
    this.broadcast('state', this.getPublicState());
    return this.config;
  }

  // Poll outside NSE hours too? A rule saved through /api/settings wins; otherwise POLL_ALWAYS in
  // .env; otherwise no (09:15-15:30 IST on trading days, plus once at startup), as .env.example says.
  shouldPollAlways() {
    if (typeof this.config.pollAlways === 'boolean') return this.config.pollAlways;
    return String(process.env.POLL_ALWAYS || '').trim().toLowerCase() === 'true';
  }

  startPollLoop() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    const intervalMs = Math.max(15, Number(this.config.pollIntervalSec || 60)) * 1000;
    this.state.nextPollAt = Date.now() + intervalMs;
    this.pollTimer = setInterval(async () => {
      this.maybeRefreshRuleTrend();
      const mkt = getMarketStatus();
      if (mkt.open || this.shouldPollAlways()) {
        await this.runPollCycle();
      } else {
        this.state.nextPollAt = Date.now() + intervalMs;
      }
    }, intervalMs);
  }

  mergeUpstoxTicks(ticks = {}) {
    let updated = 0;
    for (const [sym, q] of Object.entries(ticks)) {
      const s = this.state.stocksBySymbol.get(sym);
      if (!s || !q || !q.ltp) continue;
      if (q.ltp > 0) s.ltp = q.ltp;
      if (q.prev > 0) s.prev = q.prev;
      if (q.chg_pct !== undefined) s.chg_pct = q.chg_pct;
      else if (s.prev > 0) s.chg_pct = Number((((s.ltp - s.prev) / s.prev) * 100).toFixed(2));
      if (q.vwap > 0) {
        s.vwap = q.vwap;
        s.vwap_src = 'LIVE_QUOTE';
      } else if (q.ltp > 0 && s.vwap_src !== 'LIVE_QUOTE') {
        s.vwap = null;
      }
      // buy_pct must be TRADE-side (aggressor) share, never the resting-book ratio, or it
      // duplicates `imb`. Prefer Upstox tick-classified aggressor %, once reliable; otherwise
      // keep the trade-based buy_pct from Tredye. Book ratio is kept for display only.
      const broker = this.getBrokerClient();
      const tags = this._brokerSourceTags();
      const aggr = broker?.aggressor?.get(sym);
      if (aggr?.reliable) {
        s.buy_pct = aggr.buyPct;
        s.buy_pct_src = tags.aggr;
        s.aggr_coverage_pct = aggr.coveragePct;
      } else if (q.aggr_buy_pct !== null && q.aggr_buy_pct !== undefined) {
        s.buy_pct = q.aggr_buy_pct;
        s.buy_pct_src = tags.aggr;
      } else if (s.buy_pct !== undefined && s.buy_pct !== null && !s.buy_pct_src) {
        s.buy_pct_src = 'TREDYE';
      }
      if (q.book_buy_pct !== null && q.book_buy_pct !== undefined) s.book_buy_pct = q.book_buy_pct;
      if (q.imb !== null && q.imb !== undefined) s.imb = q.imb;
      if (q.oi > 0) s.oi = q.oi;
      if (q.depth) {
        s.depth = q.tbq || q.tsq ? { ...q.depth, tbq: q.tbq, tsq: q.tsq } : q.depth;
      } else if (q.tbq > 0 || q.tsq > 0) {
        s.depth = { ...(s.depth || {}), tbq: q.tbq, tsq: q.tsq };
      }
      if (q.volume > 0) s.volume = q.volume;
      if (q.ltt > 0) s.ltt = Math.max(Number(s.ltt) || 0, q.ltt);
      if (q.lastTradeDate) s.quoteDate = q.lastTradeDate;
      updated++;
    }
    return updated;
  }

  /**
   * Advances every still-TRACKING alert outcome with the latest candles + LTP.
   * Runs each poll; finalizes rows once their session has closed.
   */
  updateAlertOutcomes(nowMs = Date.now()) {
    const open = this.store.listTrackingOutcomes();
    if (!open.length) return 0;
    const isLiveData = this.state.sourceMode === 'LIVE' || this.state.sourceMode === 'UPSTOX_LIVE';
    const pollMs = Math.max(15, Number(this.config.pollIntervalSec || 60)) * 1000;
    let changed = 0;
    for (const row of open) {
      const detail = this.state.detailBySymbol.get(row.symbol);
      const stock = this.state.stocksBySymbol.get(row.symbol);
      const next = advanceOutcome(row, {
        candles: isLiveData ? detail?.candles : [],
        candleMin: detail?.candle_min || 3,
        ltp: isLiveData ? stock?.ltp : null,
        nowMs,
        lateToleranceMs: Math.max(150000, pollMs * 2.5),
      });
      if (JSON.stringify(next) !== JSON.stringify(row)) {
        this.store.updateOutcome(next);
        changed++;
      }
    }
    return changed;
  }

  getObRuleTrend() {
    try {
      return JSON.parse(fs.readFileSync(this.ruleTrendFile, 'utf8'));
    } catch {
      return null;
    }
  }

  /**
   * Once a session has closed and Upstox has its candles (20 minutes after 15:30), re-run the
   * order-block backtest so /edge charts every rule up to that session. It runs as a child process:
   * the replay is ~10 s of CPU that would otherwise stall the live feed. It only fetches the days
   * missing from data/backtest-cache, and retries at most every 2 hours.
   */
  maybeRefreshRuleTrend(now = Date.now()) {
    if (this.ruleTrendRunning || this.dryRun || this.demoMode || !this.upstox?.isConnected?.()) return false;
    if (sessionLive(now)) return false;
    const day = sessionDay(now);
    if (now < sessionCloseMs(day) + 20 * 60000) return false;
    const cur = this.getObRuleTrend();
    if (cur && cur.to >= day) return false;
    if (now - this.ruleTrendRunAt < 2 * 3600 * 1000) return false;
    this.ruleTrendRunAt = now;
    this.ruleTrendRunning = true;
    const root = path.join(__dirname, '..', '..');
    const args = ['--env-file-if-exists=.env', 'scripts/backtest-ob.js', '--days', '90', '--trend', this.ruleTrendFile, '--quiet'];
    const timeout = 15 * 60000;
    execFile(process.execPath, args, { cwd: root, timeout, maxBuffer: 16 << 20 }, (err, _stdout, stderr) => {
      this.ruleTrendRunning = false;
      if (err) console.warn(`[rule-trend] ${TredyeFlowService.ruleTrendFailure(err, stderr, timeout)}`);
      else {
        const note = TredyeFlowService.lastLine(stderr);
        console.log(`[rule-trend] refreshed through ${this.getObRuleTrend()?.to || '?'}${note ? ` (${note})` : ''}`);
      }
    });
    return true;
  }

  static lastLine(text) {
    return String(text || '').trim().split('\n').pop().trim();
  }

  /** Why the refresh child failed: timed out, or its exit code and last stderr line (not the command line). */
  static ruleTrendFailure(err, stderr, timeoutMs) {
    const why = err.killed ? `timed out after ${Math.round(timeoutMs / 60000)} min` : `exit ${err.code ?? err.signal ?? '?'}`;
    const detail = TredyeFlowService.lastLine(stderr) || String(err.message || '').split('\n')[0];
    return `refresh failed (${why}): ${detail}`;
  }

  getEdgeReport({ days = 30, includeDemo = false } = {}) {
    const d = Math.max(1, Math.min(365, Number(days) || 30));
    const rows = this.store.listOutcomeRows(Date.now() - d * 86400000, { includeDemo });
    return {
      days: d,
      generatedAt: Date.now(),
      ...buildEdgeReport(rows, { inSession: ms => Boolean(getMarketStatus(new Date(ms)).open) }),
      recent: rows.slice(0, 60),
    };
  }

  /**
   * Scoring options = terminal config + each stock's own volatility unit
   * (avg 3m candle range % over the trailing 14 candles) for VWAP normalization.
   */
  buildScoreOptions() {
    const volPctBySymbol = {};
    for (const [sym, detail] of this.state.detailBySymbol) {
      const v = trailingRangePct(detail?.candles, 14);
      if (v) volPctBySymbol[sym] = v;
    }
    return { ...this.config, volPctBySymbol };
  }

  /**
   * When the Tredye feed is not from the current session, the flow inputs only it supplies — POC,
   * CVD, and buy % until the live buy/sell classifier is reliable — belong to a stale day. Replace
   * them from each stock's own live 1-minute tape (src/engine/tape-flow.js), so the 5 checks, the
   * strength score and the Setup / Strongest Flow sorts rank on today's data. Cached per stock until
   * its tape changes. Returns how many stocks were refreshed.
   */
  setUniverseSource(source, note = null) {
    this.state.universeSource = source;
    this.state.universeNote = note;
  }

  /**
   * Every stock the broker lists futures for (NSE's F&O stocks), as the stock list when Tredye's is
   * not available: named and sectored from src/market/fno-sectors.json, priced by the broker's
   * quotes and tape. A stock already in a broker-built list keeps its object, so its live values
   * carry over between polls. Empty while the broker's instruments have not loaded.
   */
  async brokerUniverse(broker) {
    try {
      await broker.ensureInstruments?.();
    } catch {
      // use whatever instruments are already loaded
    }
    const futures = broker?.futuresBySymbol;
    if (!(futures instanceof Map) || futures.size === 0) return [];
    return [...futures.keys()]
      .filter(symbol => broker.getInstrumentKey?.(symbol))
      .sort()
      .map(symbol => {
        const prev = this.state.stocksBySymbol.get(symbol);
        const known = FNO_STOCKS[symbol];
        return Object.assign(prev?.listSrc === 'BROKER' ? prev : { symbol }, {
          name: known?.name || broker.instrumentBySymbol?.get?.(symbol)?.name || symbol,
          sector: known?.sector || 'Other',
          listSrc: 'BROKER',
        });
      });
  }

  /** Turnover (₹ crore, volume × VWAP) for broker-listed stocks, which have no Tredye `tv`; it weights the sector averages. */
  applyBrokerTurnover(stocks) {
    for (const s of stocks) {
      if (s.listSrc !== 'BROKER') continue;
      const px = Number(s.vwap) > 0 ? Number(s.vwap) : Number(s.ltp);
      if (Number(s.volume) > 0 && px > 0) s.tv = Math.round((Number(s.volume) * px) / 1e7);
    }
  }

  volumeProfileOf(sym, ltp) {
    const now = Date.now();
    const candles = this.livePaths.candles(sym, now, 1);
    if (candles.length < 30) return null;
    const last = candles[candles.length - 1];
    const key = `${candles.length}:${last[4]}:${last[5]}`;
    const hit = this.vpCache.get(sym);
    if (hit && hit.key === key) return { ...hit.vp, ltp, pos: ltp > hit.vp.vah ? 'ABOVE_VALUE' : ltp < hit.vp.val ? 'BELOW_VALUE' : ltp >= hit.vp.poc ? 'UPPER_VALUE' : 'LOWER_VALUE' };
    const vp = volumeProfile(candles, { ltp });
    if (vp) this.vpCache.set(sym, { key, vp });
    return vp;
  }

  /** Where option chains come from: Sahi when its key is connected (one request a chain, with yesterday's OI); else Angel One. */
  optionClient() {
    if (this.sahi.isConnected()) return this.sahi;
    if (this.angel.isConnected()) return this.angel;
    return null;
  }

  /**
   * Keeps the option chain of every listed stock fresh, one stock at a time, stalest first: about every 45 s from Sahi or
   * 2 minutes from Angel One while NSE trades (Angel's quote limit is shared with the live prices), every 30 minutes otherwise.
   */
  startOptionLoop() {
    clearInterval(this.optTimer);
    this.optTimer = setInterval(() => this.optionStep().catch(() => {}), 1000); // Sahi: about one chain a second; Angel One holds to one per 3 s below
    if (this.optTimer.unref) this.optTimer.unref();
  }

  async optionStep() {
    const why = r => { this._optWhy = r; };
    if (this._optBusy || this.dryRun || this.demoMode) return why(this._optBusy ? 'busy' : 'dry run / demo');
    const client = this.optionClient();
    if (!client || !this.optTop.length) return why(!client ? 'no connected broker for option chains' : 'no listed stocks yet');
    const open = Boolean(getMarketStatus().open);
    // two chains a stock (this expiry and the next): every 2 minutes from Sahi while NSE trades (80 chains in 2 minutes stays
    // inside its 120 a minute and 20,000 a day), as fast as Angel One's shared quote limit allows, every 30 minutes otherwise
    const ageMax = open ? 120000 : 30 * 60000;
    const now = Date.now();
    let pick = null;
    let oldest = Infinity;
    for (const sym of this.optTop) {
      for (const slot of ['near', 'next']) {
        const e = this.optionChains.get(`${sym}|${slot}`);
        if (e?.retryAt > now) continue; // no price yet / a failed fetch: tried again shortly, not after a full refresh interval
        const at = e?.chain ? e.at || 0 : 0;
        if (now - at >= ageMax && at < oldest) {
          oldest = at;
          pick = { sym, slot };
        }
      }
    }
    if (!pick) return why('all chains fresh');
    const key = `${pick.sym}|${pick.slot}`;
    const prev = this.optionChains.get(key);
    const ltp = Number(this.optLtp.get(pick.sym) || this.state.stocksBySymbol.get(pick.sym)?.ltp || 0);
    if (!(ltp > 0)) {
      this.optionChains.set(key, { chain: prev?.chain || null, at: prev?.at || 0, err: 'no price for the stock yet', retryAt: now + 15000 });
      return why(`no price for ${pick.sym}`);
    }
    // with Angel One, at most one option request every 3 s, so the live prices keep their pace
    if (client === this.angel && now - (this._optLastAt || 0) < 3000) return;
    this._optBusy = true;
    this._optLastAt = now;
    try {
      const chain = await client.fetchOptionChain(pick.sym, { ltp, nowMs: now, slot: pick.slot });
      if (chain) this.optionChains.set(key, { chain, at: Date.now(), err: null });
      else this.optionChains.set(key, { chain: prev?.chain || null, at: prev?.at || 0, err: 'no chain', retryAt: Date.now() + 60000 });
    } catch (err) {
      this.optionChains.set(key, { chain: prev?.chain || null, at: prev?.at || 0, err: err.message, retryAt: Date.now() + (err.status === 429 ? 10000 : 60000) });
    } finally {
      this._optBusy = false;
    }
  }

  /** The option picks for one stock, both expiries, with their chains (for the detail view and for checking). */
  optionDetail(sym) {
    const s = String(sym || '').toUpperCase();
    const one = slot => {
      const oc = this.optionChains.get(`${s}|${slot}`);
      return { expiry: oc?.chain?.expiry || null, source: oc?.chain?.source || null, refreshedAt: oc?.at || null, error: oc?.err || null, chain: oc?.chain || null };
    };
    return { symbol: s, listed: this.optTop.includes(s), loop: this._optWhy || null, loopRunning: Boolean(this.optTimer), near: one('near'), next: one('next') };
  }

  applyTapeFlow(stocks) {
    const asof = this.state.orderflowMeta?.asof ? this.state.orderflowMeta.asof * 1000 : 0;
    const now = Date.now();
    const tags = this._brokerSourceTags();
    this.state.flowSource = asof && istDay(asof) === sessionDay(now) ? 'TREDYE' : tags.tape;
    if (this.state.flowSource !== tags.tape) return 0;
    this.tapeFlowCache = this.tapeFlowCache || new Map();
    let n = 0;
    for (const s of stocks) {
      const candles = this.livePaths.candles(s.symbol, now, 1);
      if (candles.length < 5) continue;
      const last = candles[candles.length - 1];
      const key = `${candles.length}:${last[4]}:${last[5]}`;
      let hit = this.tapeFlowCache.get(s.symbol);
      if (!hit || hit.key !== key) {
        const v = tapeFlowStats(candles);
        if (!v) continue;
        hit = { key, v };
        this.tapeFlowCache.set(s.symbol, hit);
      }
      const v = hit.v;
      s.poc = v.poc;
      if (!(s.vwap > 0) && v.vwap > 0) s.vwap = v.vwap;
      s.cvd = v.cvd;
      if (!(Number(s.volume) >= v.volume)) s.volume = v.volume;
      if (s.buy_pct_src !== tags.aggr && v.buyPct !== null) {
        s.buy_pct = v.buyPct;
        s.buy_pct_src = tags.tape;
      }
      s.flow_src = tags.tape;
      n++;
    }
    return n;
  }

  recomputeFromCurrentStocks() {
    const stocks = [...this.state.stocksBySymbol.values()];
    if (stocks.length === 0) return;
    this.applyTapeFlow(stocks);
    this.applyLiveOi(stocks);
    this.applyBrokerTurnover(stocks);
    const ranked = scoreAndRankUniverse(stocks, this.buildScoreOptions());
    this.state.flowBySymbol = ranked.bySymbol;
    this.state.sectors = ranked.sectors;
    this.state.topBull = ranked.topBull.map(({ stock, flow }) => this.enrichCardItem(stock, flow));
    this.state.topBear = ranked.topBear.map(({ stock, flow }) => this.enrichCardItem(stock, flow));
    this.state.allRanked = ranked.rankedStocks.map(({ stock, flow }) => this.enrichCardItem(stock, flow));
    this.state.lastPollAt = Date.now();
  }

  async ensureUpstoxWebSocket(symbols) {
    const broker = this.getBrokerClient();
    const tags = this._brokerSourceTags();
    if (!broker.isConnected()) return false;
    const syms = symbols || [...this.state.stocksBySymbol.keys()];
    if (syms.length === 0) return false;

    return broker.startWebSocket(syms, (ticks, marketStatus, extra) => {
      if (extra?.futures) this.pendingFutTicks = true;
      const now = Date.now();
      for (const [sym, q] of Object.entries(ticks)) this.livePaths.tick(sym, q?.ltp, now, q?.volume);
      Object.assign(this.pendingUpstoxTicks, ticks);
      if (this.upstoxTickTimer) return;
      this.upstoxTickTimer = setTimeout(() => {
        this.upstoxTickTimer = null;
        const batch = this.pendingUpstoxTicks;
        this.pendingUpstoxTicks = {};
        const futMoved = this.pendingFutTicks;
        this.pendingFutTicks = false;
        if (this.mergeUpstoxTicks(batch) > 0 || futMoved) {
          this.state.sourceMode = tags.live;
          this.recomputeFromCurrentStocks();
          this.broadcast('upstox_tick', {
            ts: Date.now(),
            symbols: Object.keys(batch),
            marketProvider: this.marketProvider,
            broker: broker.getStatus(),
            upstox: this.upstox.getStatus(),
            zerodhaMcp: this.zerodhaMcp.getStatus(),
            angel: this.angel.getStatus(),
      sahi: this.sahi.getStatus(),
          });
          this.broadcast('state', this.getPublicState());
        }
      }, 900);
    });
  }

  getUpstoxStatus() {
    return this.upstox.getStatus();
  }

  _saveEnv(updates) {
    saveDotEnvKeyValues(updates, this.envFile, { updateProcessEnv: this.persistProcessEnv });
  }

  updateUpstoxConfig({ apiKey, apiSecret, redirectUri, accessToken }) {
    const envUpdates = {};
    if (apiKey !== undefined) envUpdates.UPSTOX_API_KEY = String(apiKey).trim();
    if (apiSecret !== undefined && apiSecret !== '') envUpdates.UPSTOX_API_SECRET = String(apiSecret).trim();
    if (redirectUri !== undefined && String(redirectUri).trim()) {
      envUpdates.UPSTOX_REDIRECT_URI = String(redirectUri).trim();
    }
    const cleanToken = accessToken !== undefined ? normalizeBearerToken(accessToken) : '';
    if (cleanToken) {
      envUpdates.UPSTOX_ACCESS_TOKEN = cleanToken;
    }
    this._saveEnv(envUpdates);
    this.upstox.updateConfig({ apiKey, apiSecret, redirectUri, accessToken: cleanToken || undefined });
    if (cleanToken) this.upstox.resetFeedForNewToken();

    if (this.upstox.isConnected() && !this.dryRun) {
      this.ensureUpstoxWebSocket().catch(() => {});
      this.runPollCycle({ manual: true }).catch(() => {});
    }
    this.broadcast('state', this.getPublicState());
    return {
      ok: true,
      status: this.upstox.getStatus(),
      authUrl: this.upstox.isConfigured() ? this.upstox.getAuthUrl() : null,
    };
  }

  async saveUpstoxAccessToken(rawToken, { verify = true } = {}) {
    const cleanToken = normalizeBearerToken(rawToken);
    if (!cleanToken) {
      const err = new Error('Upstox token is required');
      err.status = 400;
      throw err;
    }

    if (verify) {
      await this.upstox.verifyAccessToken(cleanToken);
    }

    const claims = decodeJwtClaims(cleanToken);
    const isLongLived = Boolean(
      claims?.expMs && claims?.iatMs && claims.expMs - claims.iatMs >= 30 * 86400 * 1000
    );
    const tokenSource = isLongLived ? 'analytics' : 'manual';

    this._saveEnv({
      UPSTOX_ACCESS_TOKEN: cleanToken,
      UPSTOX_EXTENDED_TOKEN: '',
    });
    this.upstox.updateConfig({
      accessToken: cleanToken,
      extendedToken: '',
      tokenSource,
    });
    // a new token connects the live feed at once, not after a retry delay left by the old one
    this.upstox.resetFeedForNewToken();

    if (this.upstox.isConnected() && !this.dryRun) {
      this.ensureUpstoxWebSocket().catch(() => {});
      this.runPollCycle({ manual: true }).catch(() => {});
    }
    this.broadcast('state', this.getPublicState());
    return { ok: true, status: this.upstox.getStatus() };
  }

  async completeUpstoxOAuth(code) {
    const profile = await this.upstox.exchangeCode(code);
    this._saveEnv({
      UPSTOX_ACCESS_TOKEN: this.upstox.accessToken,
      UPSTOX_EXTENDED_TOKEN: this.upstox.extendedToken || '',
    });
    this.upstox.resetFeedForNewToken();
    if (!this.dryRun) {
      await this.runPollCycle({ manual: true });
      this.ensureUpstoxWebSocket().catch(() => {});
    }
    this.broadcast('state', this.getPublicState());
    return { profile, status: this.upstox.getStatus() };
  }

  disconnectUpstox() {
    this.upstox.clearToken();
    this._saveEnv({
      UPSTOX_ACCESS_TOKEN: '',
      UPSTOX_EXTENDED_TOKEN: '',
    });
    this.broadcast('state', this.getPublicState());
    return this.upstox.getStatus();
  }

  getZerodhaMcpStatus() {
    return this.zerodhaMcp.getStatus();
  }

  setMarketProvider(provider = 'upstox', { requireConnected = false } = {}) {
    const norm =
      provider === 'angel' || provider === 'angelone' || provider === 'angel_one'
        ? 'angel'
        : provider === 'sahi'
        ? 'sahi'
        : provider === 'zerodha_mcp' || provider === 'zerodha-mcp' || provider === 'zerodha'
        ? 'zerodha_mcp'
        : 'upstox';
    if (requireConnected && this.marketProvider !== norm) {
      const target = norm === 'angel' ? this.angel : norm === 'sahi' ? this.sahi : norm === 'zerodha_mcp' ? this.zerodhaMcp : this.upstox;
      if (!target.isConnected()) {
        return {
          ok: false,
          error:
            norm === 'sahi'
              ? `Sahi is not connected: ${String(this.sahi.lastError || 'save an approved API key in Settings').replace(/\.+$/, '')}.`
              : norm === 'angel'
              ? `Angel One is not connected: ${String(this.angel.lastError || 'check the keys in .env').replace(/\.+$/, '')}.`
              : norm === 'zerodha_mcp'
              ? 'Zerodha Kite MCP is not connected: click Login via Kite MCP, then Verify & Activate MCP (that switches to it once it works).'
              : 'Upstox is not connected: save a 1-Year Analytics Token first.',
          marketProvider: this.marketProvider,
          status: this.getBrokerClient().getStatus(),
        };
      }
    }
    if (this.marketProvider !== norm) {
      this.upstox.stopWebSocket();
      this.zerodhaMcp.stopWebSocket();
      this.angel.stopWebSocket();
      this.sahi.stopWebSocket();
      this.marketProvider = norm;
      this.providerNote = null;
      this._saveEnv({ MARKET_DATA_PROVIDER: norm });
      this.updateConfig({ marketProvider: norm });
      const broker = this.getBrokerClient();
      if (broker.isConnected() && !this.dryRun) {
        this.ensureUpstoxWebSocket().catch(() => {});
        this.runPollCycle({ manual: true }).catch(() => {});
      }
      this.broadcast('state', this.getPublicState());
    }
    return {
      ok: true,
      marketProvider: this.marketProvider,
      status: this.getBrokerClient().getStatus(),
    };
  }

  updateZerodhaMcpConfig({
    mcpUrl,
    mcpTransport,
    apiKey,
    apiSecret,
    accessToken,
    pollIntervalMs,
    activate,
  } = {}) {
    const envUpdates = {};
    if (mcpUrl !== undefined && String(mcpUrl).trim()) envUpdates.ZERODHA_MCP_URL = String(mcpUrl).trim();
    const envStdio =
      this.zerodhaMcp.mcpTransport === 'stdio' ||
      String(process.env.ZERODHA_MCP_TRANSPORT || '').trim().toLowerCase() === 'stdio';
    const nextTransport =
      !envStdio && mcpTransport !== undefined && String(mcpTransport).trim()
        ? String(mcpTransport).trim().toLowerCase()
        : undefined;
    const appliedTransport =
      nextTransport && ['auto', 'http', 'sse'].includes(nextTransport) ? nextTransport : undefined;
    if (appliedTransport) {
      envUpdates.ZERODHA_MCP_TRANSPORT = appliedTransport;
    }
    if (apiKey !== undefined) envUpdates.ZERODHA_API_KEY = String(apiKey).trim();
    if (apiSecret !== undefined && apiSecret !== '') envUpdates.ZERODHA_API_SECRET = String(apiSecret).trim();
    const cleanToken = accessToken !== undefined ? normalizeBearerToken(accessToken) : '';
    if (cleanToken) envUpdates.ZERODHA_ACCESS_TOKEN = cleanToken;
    if (pollIntervalMs !== undefined && Number(pollIntervalMs) >= 3000) {
      envUpdates.ZERODHA_MCP_POLL_MS = String(Number(pollIntervalMs));
    }

    this._saveEnv(envUpdates);
    this.zerodhaMcp.updateConfig({
      mcpUrl,
      mcpTransport: appliedTransport,
      apiKey,
      apiSecret,
      accessToken: cleanToken || undefined,
      pollIntervalMs,
    });

    if (activate) {
      this.setMarketProvider('zerodha_mcp');
    } else if (this.marketProvider === 'zerodha_mcp' && this.zerodhaMcp.isConnected() && !this.dryRun) {
      this.ensureUpstoxWebSocket().catch(() => {});
      this.runPollCycle({ manual: true }).catch(() => {});
    }

    this.broadcast('state', this.getPublicState());
    return { ok: true, status: this.zerodhaMcp.getStatus(), marketProvider: this.marketProvider };
  }

  async initiateZerodhaMcpLogin(redirectUri) {
    const res = await this.zerodhaMcp.initiateLogin(redirectUri);
    this.broadcast('state', this.getPublicState());
    return {
      ok: true,
      authMode: res?.authMode || 'mcp_tool',
      loginUrl: res?.loginUrl || null,
      connected: this.zerodhaMcp.isConnected(),
      status: this.zerodhaMcp.getStatus(),
    };
  }

  async completeZerodhaMcpOAuth(code, state, { activate = true } = {}) {
    const profile = await this.zerodhaMcp.exchangeOAuthCode(code, state);
    const envUpdates = {};
    if (this.zerodhaMcp.accessToken) envUpdates.ZERODHA_ACCESS_TOKEN = this.zerodhaMcp.accessToken;
    if (this.zerodhaMcp.sessionId) envUpdates.ZERODHA_MCP_SESSION_ID = this.zerodhaMcp.sessionId;
    if (Object.keys(envUpdates).length) this._saveEnv(envUpdates);

    if (activate && this.marketProvider !== 'zerodha_mcp') {
      this.setMarketProvider('zerodha_mcp');
    } else if (!this.dryRun) {
      await this.runPollCycle({ manual: true });
      this.ensureUpstoxWebSocket().catch(() => {});
    }
    this.broadcast('state', this.getPublicState());
    return { profile, status: this.zerodhaMcp.getStatus(), marketProvider: this.marketProvider };
  }

  async verifyAndSaveZerodhaMcpSession(rawToken = '', { activate = true } = {}) {
    const verified = await this.zerodhaMcp.verifyAccessToken(rawToken);
    const envUpdates = {};
    if (verified.token) envUpdates.ZERODHA_ACCESS_TOKEN = verified.token;
    if (this.zerodhaMcp.sessionId) envUpdates.ZERODHA_MCP_SESSION_ID = this.zerodhaMcp.sessionId;
    if (Object.keys(envUpdates).length) this._saveEnv(envUpdates);

    if (activate && this.marketProvider !== 'zerodha_mcp') {
      this.setMarketProvider('zerodha_mcp');
    } else if (this.marketProvider === 'zerodha_mcp' && this.zerodhaMcp.isConnected() && !this.dryRun) {
      this.ensureUpstoxWebSocket().catch(() => {});
      this.runPollCycle({ manual: true }).catch(() => {});
    }

    this.broadcast('state', this.getPublicState());
    return { ok: true, status: this.zerodhaMcp.getStatus(), marketProvider: this.marketProvider };
  }

  disconnectZerodhaMcp() {
    this.zerodhaMcp.clearToken();
    this._saveEnv({
      ZERODHA_ACCESS_TOKEN: '',
      ZERODHA_MCP_SESSION_ID: '',
    });
    this.broadcast('state', this.getPublicState());
    return this.zerodhaMcp.getStatus();
  }

  async start() {
    if (this.dryRun) {
      await this.runPollCycle({ forceDemo: !this.client.hasCredentials() });
      printDryRunSummary(this.state, this.store);
      this.store.close();
      return;
    }

    const { server, broadcast } = createDashboardServer(this);
    this.broadcast = broadcast;
    this.server = server;

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', resolve);
    });

    console.log(`🚀 Trade Easy Flow running at ${this.dashboardUrl}`);

    if (this.marketProvider === 'angel') {
      // sign in to Angel One and read its instrument list first, so the first poll already has the F&O stocks
      try {
        if (await this.angel.ensureSession()) {
          console.log('✅ Angel One connected');
          await this.angel.ensureInstruments();
          console.log(`   ${this.angel.futuresBySymbol.size} F&O stocks, ${this.angel.instrumentBySymbol.size} NSE stocks mapped`);
        } else {
          console.log(`⚠️  Angel One is not connected: ${this.angel.lastError || 'keys missing'}`);
        }
      } catch (err) {
        console.log(`⚠️  Angel One: ${err.message}`);
      }
    }
    if (this.marketProvider === 'sahi') {
      try {
        if (await this.sahi.ensureSession()) {
          console.log('✅ Sahi connected');
          await this.sahi.ensureInstruments();
          console.log(`   ${this.sahi.futuresBySymbol.size} F&O stocks, ${this.sahi.instrumentBySymbol.size} NSE stocks mapped`);
        } else {
          console.log(`⚠️  Sahi is not connected: ${this.sahi.lastError || 'no API key saved'}`);
          // a Regular Sahi key needs approving every trading day: do not start the day with no prices. Angel One is used for this
          // session only (the saved choice stays Sahi, so it is tried again at the next start).
          if (this.angel.isConfigured() && (await this.angel.ensureSession())) {
            this.marketProvider = 'angel';
            this.providerNote = `Sahi was not connected (${this.sahi.lastError || 'no key'}), so Angel One is the source for this session.`;
            console.log(`   ${this.providerNote}`);
            await this.angel.ensureInstruments();
          }
        }
      } catch (err) {
        console.log(`⚠️  Sahi: ${err.message}`);
      }
    }
    this.startOptionLoop(); // its own pace and guards: it does not wait for the first (slow, backfilling) poll round
    await this.runPollCycle();
    this.startPollLoop();
  }

  /**
   * Shut down cleanly (SIGTERM from a launchd restart, Ctrl-C): close the broker feeds with a
   * proper WebSocket close so the broker frees the connection at once instead of holding it as
   * a dropped one, then stop the loops, the server and the database.
   */
  stop() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
    clearInterval(this.optTimer);
    this.optTimer = null;
    try {
      this.upstox.stopWebSocket();
    } catch {}
    try {
      this.zerodhaMcp.stopWebSocket();
    } catch {}
    try {
      this.angel.stopWebSocket();
    } catch {}
    try {
      this.sahi.stopWebSocket();
    } catch {}
    this.server?.close();
    this.server?.closeAllConnections?.();
    try {
      this.store.close();
    } catch {}
  }
}

module.exports = { TredyeFlowService };
