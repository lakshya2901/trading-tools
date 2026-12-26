'use strict';

/**
 * Angel One (SmartAPI) market-data provider.
 *
 * It offers the same surface as the Upstox and Zerodha providers, so the service can use it as
 * `getBrokerClient()`: quotes with 5-level depth, futures open interest, intraday and daily candles and a
 * live feed. Angel's feed is request/response here (the same way the Zerodha MCP provider works): the
 * quote API is polled for the stocks and their near and next-month futures, inside Angel's rate limits.
 *
 * It only reads market data. It never places an order.
 *
 * Keys (in .env, never printed): ANGEL_API_KEY, ANGEL_CLIENT_CODE, ANGEL_MPIN, ANGEL_TOTP_SECRET.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AggressorTracker } = require('../engine/aggressor');
const { getMarketStatus } = require('../market/hours');
const { decodeJwtClaims, normalizeBearerToken } = require('../upstox/jwt');
const { IST_OFFSET_MS, istDateStr, computeOrderBookStats } = require('../market/quote-utils');

const BASE_URL = 'https://apiconnect.angelone.in';
const MASTER_URL = 'https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json';
const QUOTE_BATCH = 50; // SmartAPI: at most 50 tokens a quote request
const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
const INTERVALS = { 1: 'ONE_MINUTE', 3: 'THREE_MINUTE', 5: 'FIVE_MINUTE', 10: 'TEN_MINUTE', 15: 'FIFTEEN_MINUTE', 30: 'THIRTY_MINUTE', 60: 'ONE_HOUR' };

function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(input || '').replace(/[\s=-]+/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) continue;
    value = ((value << 5) | idx) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 6238 one-time code (the 6 digits Angel asks for at login). */
function totp(secret, nowMs = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 30000)));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const o = h[h.length - 1] & 15;
  const code = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(code % 1000000).padStart(6, '0');
}

/** "30DEC2026" (instrument list) -> ms at 15:30 IST that day, when the contract stops trading. */
function parseAngelExpiry(s) {
  const m = /^(\d{1,2})([A-Z]{3})(\d{4})$/.exec(String(s || '').trim().toUpperCase());
  if (!m || !(m[2] in MONTHS)) return 0;
  return Date.UTC(Number(m[3]), MONTHS[m[2]], Number(m[1]), 10, 0, 0);
}

/** "23-Dec-2026 15:29:59" (quote time, IST) -> epoch ms. */
function parseAngelTime(s) {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return 0;
  const mon = MONTHS[m[2].toUpperCase()];
  if (mon === undefined) return 0;
  return Date.UTC(Number(m[3]), mon, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) - IST_OFFSET_MS;
}

// the exchange lists its own test contracts (011NSETEST, 021NSETEST...) beside the real stocks: they are not stocks
const TEST_UNDERLYING = /NSETEST$/;

const sleep = ms => new Promise(r => setTimeout(r, ms));

class AngelError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

class AngelClient {
  constructor(options = {}) {
    const env = process.env;
    this.provider = 'angel';
    this.apiKey = String(options.apiKey ?? env.ANGEL_API_KEY ?? '').trim();
    this.clientCode = String(options.clientCode ?? env.ANGEL_CLIENT_CODE ?? '').trim();
    this.mpin = String(options.mpin ?? env.ANGEL_MPIN ?? '').trim();
    this.totpSecret = String(options.totpSecret ?? env.ANGEL_TOTP_SECRET ?? '').trim();
    const dir = options.dataDir || path.join(process.cwd(), 'data');
    this.sessionFile = options.sessionFile || path.join(dir, 'angel-session.json');
    this.instrumentsFile = options.instrumentsFile || path.join(dir, 'angel-instruments-map.json');
    this.pollIntervalMs = Math.max(3000, Number(options.pollIntervalMs || env.ANGEL_POLL_MS || 4000));
    this.futPollMs = Math.max(20000, Number(options.futPollMs || env.ANGEL_FUT_POLL_MS || 45000));
    this.quoteGapMs = Math.max(400, Number(options.quoteGapMs || env.ANGEL_QUOTE_GAP_MS || 1100));
    this.candleGapMs = Math.max(400, Number(options.candleGapMs || env.ANGEL_CANDLE_GAP_MS || 700));
    this.fetchImpl = options.fetch || globalThis.fetch;

    this.jwt = '';
    this.feedToken = '';
    this.refreshToken = '';
    this.expiresAt = 0;
    this.issuedAt = 0;
    this.authFailed = false;
    this.userProfile = null;
    this._loginPromise = null;
    this._nextLoginAt = 0;
    this._gates = new Map();

    this.instrumentBySymbol = new Map();
    this.symbolByInstrumentKey = new Map();
    this.futuresBySymbol = new Map();
    this.optionsBySymbol = new Map(); // underlying -> stock options of its next two expiries { token, tradingSymbol, expiry, strike, type, lot }
    this.futureSymByKey = new Map();
    this.futureTicks = new Map();
    this.instrumentsLoadedAt = 0;

    this.wsConnected = false;
    this.wsWantedSymbols = [];
    this.onTickCallback = null;
    this._streamActive = false;
    this._streamInFlight = false;
    this._streamTimer = null;
    this._lastFutAt = 0;

    this.aggressor = new AggressorTracker({ minSamples: 20 });
    this.lastTickAt = 0;
    this.lastError = null;
    this.marketStatus = null;
    this.pauses = { quote: 0, candle: 0 }; // each kind of request pauses on its own: a candle limit must not stop live quotes
    this.candleCache = new Map();
    this.candleInFlight = new Map();

    this.loadSavedSession();
    this.loadCachedInstruments();
  }

  // ------------------------------------------------------------------------------------------------ session
  isConfigured() {
    return Boolean(this.apiKey && this.clientCode && this.mpin && this.totpSecret);
  }

  loadSavedSession() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.sessionFile, 'utf8'));
      if (raw?.clientCode !== this.clientCode || !raw.jwt) return;
      this.jwt = normalizeBearerToken(raw.jwt);
      this.feedToken = raw.feedToken || '';
      this.refreshToken = raw.refreshToken || '';
      this.issuedAt = Number(raw.issuedAt || 0);
      this.expiresAt = Number(raw.expiresAt || 0);
    } catch {
      // no saved session: the first call logs in
    }
  }

  saveSession() {
    try {
      fs.mkdirSync(path.dirname(this.sessionFile), { recursive: true });
      const tmp = `${this.sessionFile}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ clientCode: this.clientCode, jwt: this.jwt, feedToken: this.feedToken, refreshToken: this.refreshToken, issuedAt: this.issuedAt, expiresAt: this.expiresAt }),
        { mode: 0o600 }
      );
      fs.renameSync(tmp, this.sessionFile);
    } catch {
      // the session stays in memory
    }
  }

  clearToken() {
    this.jwt = '';
    this.feedToken = '';
    this.refreshToken = '';
    this.expiresAt = 0;
    this.authFailed = false;
    try {
      fs.unlinkSync(this.sessionFile);
    } catch {
      // nothing saved
    }
  }

  isTokenExpired() {
    return !this.jwt || (this.expiresAt > 0 && Date.now() >= this.expiresAt - 60000);
  }

  isConnected() {
    return Boolean(this.jwt) && !this.isTokenExpired() && !this.authFailed;
  }

  _headers(auth = true) {
    const h = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-UserType': 'USER',
      'X-SourceID': 'WEB',
      'X-ClientLocalIP': '127.0.0.1',
      'X-ClientPublicIP': '127.0.0.1',
      'X-MACAddress': '00:00:00:00:00:00',
      'X-PrivateKey': this.apiKey,
    };
    if (auth && this.jwt) h.Authorization = `Bearer ${this.jwt}`;
    return h;
  }

  /** Log in with the MPIN and a fresh one-time code. One login at a time; never more than one every 20 seconds. */
  async login({ force = false } = {}) {
    if (!this.isConfigured()) throw new AngelError('Angel One keys are not set in .env (ANGEL_API_KEY, ANGEL_CLIENT_CODE, ANGEL_MPIN, ANGEL_TOTP_SECRET).', 0, 'NO_KEYS');
    if (!force && this.isConnected()) return true;
    if (this._loginPromise) return this._loginPromise;
    const wait = this._nextLoginAt - Date.now();
    if (wait > 0) throw new AngelError(`Angel One login is paused for ${Math.ceil(wait / 1000)} s after the last attempt.`, 429, 'LOGIN_PAUSED');
    this._nextLoginAt = Date.now() + 20000;
    this._loginPromise = (async () => {
      try {
        const res = await this.fetchImpl(`${BASE_URL}/rest/auth/angelbroking/user/v1/loginByPassword`, {
          method: 'POST',
          headers: this._headers(false),
          body: JSON.stringify({ clientcode: this.clientCode, password: this.mpin, totp: totp(this.totpSecret) }),
          signal: AbortSignal.timeout(20000),
        });
        const body = await res.json().catch(() => ({}));
        const d = body?.data || {};
        if (!body?.status || !d.jwtToken) {
          this.authFailed = true;
          this._nextLoginAt = Date.now() + 120000; // a refused login is not retried for 2 minutes
          const why = body?.message || `HTTP ${res.status}`;
          throw new AngelError(`Angel One refused the login: ${why}${body?.errorcode ? ` (${body.errorcode})` : ''}`, res.status, body?.errorcode || 'LOGIN_REFUSED');
        }
        this.jwt = normalizeBearerToken(d.jwtToken);
        this.feedToken = d.feedToken || '';
        this.refreshToken = d.refreshToken || '';
        this.issuedAt = Date.now();
        this.expiresAt = decodeJwtClaims(this.jwt)?.expMs || Date.now() + 20 * 3600 * 1000;
        this.authFailed = false;
        this.lastError = null;
        this.userProfile = { userId: this.clientCode, user_id: this.clientCode };
        this.saveSession();
        return true;
      } finally {
        this._loginPromise = null;
      }
    })();
    return this._loginPromise;
  }

  /** Keep a valid session: log in when there is none or it is about to end. */
  async ensureSession() {
    if (this.isConnected()) return true;
    if (!this.isConfigured()) return false;
    try {
      return await this.login({ force: this.authFailed ? false : true });
    } catch (err) {
      this.lastError = err.message;
      return false;
    }
  }

  async refreshProfile() {
    return this.userProfile;
  }

  resetFeedForNewToken() {}

  // ------------------------------------------------------------------------------------------------- requests
  /** Waits its turn so calls of one kind are at least `gapMs` apart, whoever makes them. */
  async _gate(name, gapMs) {
    const prev = this._gates.get(name) || Promise.resolve();
    const mine = prev.then(() => sleep(gapMs));
    this._gates.set(name, mine.catch(() => {}));
    await prev;
  }

  async _call(pathname, body, gate, gapMs, retried = false) {
    if ((this.pauses[gate] || 0) > Date.now()) throw new AngelError('Angel One asked us to slow down; waiting.', 429, 'RATE');
    if (!(await this.ensureSession())) throw new AngelError(this.lastError || 'Not connected to Angel One', 401, 'NO_SESSION');
    await this._gate(gate, gapMs);
    let res;
    try {
      res = await this.fetchImpl(`${BASE_URL}${pathname}`, {
        method: 'POST',
        headers: this._headers(true),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(25000),
      });
    } catch (err) {
      this.lastError = `Angel One request failed: ${err.message}`;
      throw new AngelError(this.lastError, 0, 'NETWORK');
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON: handled below
    }
    const msg = String(json?.message || text || '').slice(0, 200);
    const code = String(json?.errorcode || json?.errorCode || '');
    if (process.env.ANGEL_DEBUG && (res.status !== 200 || json?.status === false)) {
      console.log(`[angel] ${pathname.split('/').pop()} -> HTTP ${res.status} ${msg}`);
    }
    if (res.status === 429 || /exceeding access rate|too many requests/i.test(msg)) {
      this.pauses[gate] = Date.now() + (gate === 'candle' ? 8000 : 15000);
      this.lastError = `Angel One ${gate} rate limit reached; pausing a few seconds.`;
      throw new AngelError(this.lastError, 429, 'RATE');
    }
    if (res.status === 401 || /invalid token|token (has )?expired|session expired/i.test(msg) || ['AG8001', 'AG8002', 'AB8050', 'AB8051'].includes(code)) {
      this.jwt = '';
      this.expiresAt = 0;
      if (!retried) return this._call(pathname, body, gate, gapMs, true);
      this.authFailed = true;
      this.lastError = `Angel One session rejected: ${msg}`;
      throw new AngelError(this.lastError, 401, code || 'AUTH');
    }
    if (!json || json.status === false) {
      this.lastError = `Angel One: ${msg || `HTTP ${res.status}`}`;
      throw new AngelError(this.lastError, res.status, code);
    }
    this.lastError = null;
    return json.data;
  }

  // ----------------------------------------------------------------------------------------------- instruments
  loadCachedInstruments() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.instrumentsFile, 'utf8'));
      if (!raw || !Array.isArray(raw.entries)) return false;
      this.instrumentBySymbol.clear();
      this.symbolByInstrumentKey.clear();
      for (const item of raw.entries) {
        this.instrumentBySymbol.set(item.sym, item);
        this.symbolByInstrumentKey.set(item.key, item.sym);
        this.symbolByInstrumentKey.set(String(item.instrumentToken), item.sym);
      }
      this.futuresBySymbol = new Map(Object.entries(raw.futures || {}).filter(([k]) => !TEST_UNDERLYING.test(k)));
      this.optionsBySymbol = new Map(Object.entries(raw.options || {}));
      this.instrumentsLoadedAt = Number(raw.loadedAt || 0);
      return this.instrumentBySymbol.size > 0;
    } catch {
      return false;
    }
  }

  _saveInstrumentsCache() {
    try {
      fs.mkdirSync(path.dirname(this.instrumentsFile), { recursive: true });
      fs.writeFileSync(
        this.instrumentsFile,
        JSON.stringify({ version: 1, loadedAt: this.instrumentsLoadedAt, entries: [...this.instrumentBySymbol.values()], futures: Object.fromEntries(this.futuresBySymbol), options: Object.fromEntries(this.optionsBySymbol) })
      );
    } catch {
      // the map stays in memory
    }
  }

  /** The instrument list is public and large (about 40 MB), so it is read once a day and only what is needed is kept. */
  async ensureInstruments(force = false) {
    if (!force && this.instrumentBySymbol.size > 100 && this.optionsBySymbol.size > 50 && Date.now() - this.instrumentsLoadedAt < 18 * 3600 * 1000) return;
    try {
      const res = await this.fetchImpl(MASTER_URL, { signal: AbortSignal.timeout(120000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rows = await res.json();
      const eq = new Map();
      const futs = new Map();
      const opts = new Map();
      for (const r of rows) {
        if (r.exch_seg === 'NSE' && /-EQ$/.test(r.symbol || '')) {
          const sym = r.symbol.replace(/-EQ$/, '').toUpperCase();
          if (!eq.has(sym)) eq.set(sym, { sym, key: `NSE:${sym}`, instrumentToken: String(r.token), exchangeToken: String(r.token), name: r.name || sym, isin: '', lotSize: Number(r.lotsize || 1) });
        } else if (r.exch_seg === 'NFO' && r.instrumenttype === 'FUTSTK') {
          const under = String(r.name || '').toUpperCase().trim();
          const expiry = parseAngelExpiry(r.expiry);
          if (!under || !expiry || TEST_UNDERLYING.test(under)) continue;
          const list = futs.get(under) || [];
          list.push({ key: `NFO:${r.symbol}`, tradingSymbol: String(r.symbol).toUpperCase(), instrumentToken: String(r.token), expiry, lot: Number(r.lotsize || 1) });
          futs.set(under, list);
        } else if (r.exch_seg === 'NFO' && r.instrumenttype === 'OPTSTK') {
          const under = String(r.name || '').toUpperCase().trim();
          const expiry = parseAngelExpiry(r.expiry);
          const sym = String(r.symbol || '').toUpperCase();
          const type = sym.endsWith('CE') ? 'CE' : sym.endsWith('PE') ? 'PE' : '';
          const strike = Number(r.strike) / 100;
          if (!under || !expiry || !type || !(strike > 0) || expiry < Date.now() || TEST_UNDERLYING.test(under)) continue;
          const list = opts.get(under) || [];
          list.push({ token: String(r.token), tradingSymbol: sym, expiry, strike, type, lot: Number(r.lotsize || 1) });
          opts.set(under, list);
        }
      }
      if (eq.size < 500) throw new Error('the instrument list had too few NSE stocks');
      for (const list of futs.values()) list.sort((a, b) => a.expiry - b.expiry);
      // options: only the next two expiries are kept (the third month barely trades), strikes in order
      for (const [under, list] of opts) {
        const exps = [...new Set(list.map(o => o.expiry))].sort((a, b) => a - b).slice(0, 2);
        opts.set(under, list.filter(o => exps.includes(o.expiry)).sort((a, b) => a.expiry - b.expiry || a.strike - b.strike || (a.type < b.type ? -1 : 1)));
      }
      this.optionsBySymbol = opts;
      this.instrumentBySymbol = eq;
      this.symbolByInstrumentKey.clear();
      for (const e of eq.values()) {
        this.symbolByInstrumentKey.set(e.key, e.sym);
        this.symbolByInstrumentKey.set(e.instrumentToken, e.sym);
      }
      this.futuresBySymbol = futs;
      this.instrumentsLoadedAt = Date.now();
      this._saveInstrumentsCache();
    } catch (err) {
      this.lastError = `Angel One instrument list: ${err.message}`;
    }
  }

  getInstrumentKey(symbol) {
    const sym = String(symbol || '').toUpperCase().trim();
    if (!sym) return null;
    return this.instrumentBySymbol.get(sym)?.key || `NSE:${sym}`;
  }

  getInstrumentToken(symbolOrKey) {
    const raw = String(symbolOrKey || '').trim().toUpperCase();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) return raw;
    if (raw.startsWith('NFO:')) {
      for (const list of this.futuresBySymbol.values()) {
        const f = list.find(x => x.key === raw);
        if (f) return f.instrumentToken;
      }
      return null;
    }
    const sym = raw.includes(':') ? raw.split(':')[1] : raw;
    return this.instrumentBySymbol.get(sym)?.instrumentToken || null;
  }

  activeFutures(symbol, nowMs = Date.now()) {
    const list = this.futuresBySymbol.get(String(symbol || '').toUpperCase().trim()) || [];
    return list.filter(f => f.expiry > nowMs).slice(0, 2);
  }

  liveFuturesOi(symbol, nowMs = Date.now()) {
    const contracts = this.activeFutures(symbol, nowMs);
    if (!contracts.length) return null;
    let oi = 0;
    let prevOi = 0;
    let seen = 0;
    let ts = 0;
    for (const f of contracts) {
      const t = this.futureTicks.get(f.key);
      if (!t || !(t.oi >= 0)) continue;
      oi += t.oi;
      prevOi = prevOi !== null && t.prevOi > 0 ? prevOi + t.prevOi : null;
      seen++;
      ts = Math.max(ts, t.ts || 0);
    }
    if (seen !== contracts.length) return null;
    const near = this.futureTicks.get(contracts[0].key);
    return { oi, prevOi: prevOi > 0 ? prevOi : null, ts, contracts, nearLtp: near?.ltp || null, nearPrev: near?.cp || null };
  }

  // ------------------------------------------------------------------------------------------------- quotes
  /** Raw FULL-mode quotes for tokens of one exchange, 50 a request, spaced to stay inside the quote limit. */
  async _quoteRaw(exchange, tokens) {
    const out = [];
    for (let i = 0; i < tokens.length; i += QUOTE_BATCH) {
      const data = await this._call(
        '/rest/secure/angelbroking/market/v1/quote/',
        { mode: 'FULL', exchangeTokens: { [exchange]: tokens.slice(i, i + QUOTE_BATCH) } },
        'quote',
        this.quoteGapMs
      );
      out.push(...(data?.fetched || []));
    }
    return out;
  }

  _normalizeQuote(q, sym) {
    const ltp = Number(q.ltp || 0);
    if (!ltp) return null;
    const prev = Number(q.close || 0) > 0 ? Number(q.close) : Number.isFinite(Number(q.netChange)) ? Number((ltp - Number(q.netChange)).toFixed(4)) : ltp;
    const chgPct = prev > 0 ? ((ltp - prev) / prev) * 100 : 0;
    const tbq = Number(q.totBuyQuant || 0);
    const tsq = Number(q.totSellQuant || 0);
    const { bookBuyPct, imb } = computeOrderBookStats(tbq, tsq);
    let depth = null;
    if (q.depth && (Array.isArray(q.depth.buy) || Array.isArray(q.depth.sell))) {
      depth = {
        buy: (q.depth.buy || []).map(l => ({ price: Number(l.price), quantity: Number(l.quantity) })),
        sell: (q.depth.sell || []).map(l => ({ price: Number(l.price), quantity: Number(l.quantity) })),
      };
    }
    const ltt = parseAngelTime(q.exchTradeTime) || parseAngelTime(q.exchFeedTime) || 0;
    return {
      symbol: sym,
      instrumentKey: `NSE:${sym}`,
      ltp,
      prev,
      chg_pct: Number(chgPct.toFixed(2)),
      open: Number(q.open || ltp),
      high: Number(q.high || ltp),
      low: Number(q.low || ltp),
      volume: Number(q.tradeVolume || 0),
      vwap: Number(q.avgPrice || 0) || null,
      oi: Number(q.opnInterest || 0) || null,
      tbq,
      tsq,
      book_buy_pct: bookBuyPct,
      imb,
      depth,
      ltt,
      lastTradeDate: istDateStr(ltt) || '',
      ts: parseAngelTime(q.exchFeedTime) || ltt || Date.now(),
    };
  }

  async _equityQuotes(symbols) {
    const tokenToSym = new Map();
    for (const raw of symbols) {
      const sym = String(raw || '').toUpperCase().trim();
      const tok = this.instrumentBySymbol.get(sym)?.instrumentToken;
      if (sym && tok) tokenToSym.set(String(tok), sym);
    }
    if (!tokenToSym.size) return {};
    const rows = await this._quoteRaw('NSE', [...tokenToSym.keys()]);
    const out = {};
    for (const r of rows) {
      const sym = tokenToSym.get(String(r.symbolToken));
      const n = sym ? this._normalizeQuote(r, sym) : null;
      if (n) out[sym] = n;
    }
    return out;
  }

  async fetchQuotes(symbols = []) {
    if (!(await this.ensureSession())) throw new Error(this.lastError || 'Angel One not connected');
    await this.ensureInstruments();
    const out = await this._equityQuotes(symbols);
    this.lastTickAt = Date.now();
    this.lastError = null;
    return out;
  }

  // ------------------------------------------------------------------------------------------------ candles
  _interval(unit, interval) {
    if (String(unit).toLowerCase().startsWith('day')) return 'ONE_DAY';
    return INTERVALS[Number(interval)] || 'FIVE_MINUTE';
  }

  _normalizeCandles(rows) {
    if (!Array.isArray(rows)) return null;
    const out = rows
      .map(c => ({ ts: Date.parse(c[0]) || 0, iso: String(c[0] || ''), o: Number(c[1]), h: Number(c[2]), l: Number(c[3]), c: Number(c[4]), v: Number(c[5] || 0), oi: 0 }))
      .filter(b => b.ts > 0 && b.o > 0 && b.c > 0)
      .sort((a, b) => a.ts - b.ts);
    return out.length ? out : null;
  }

  async _candles(exchange, token, interval, from, to) {
    const fromMs = Date.parse(`${from.replace(' ', 'T')}:00+05:30`);
    if (Number.isFinite(fromMs) && fromMs > Date.now()) return null; // before the open: Angel refuses a start time in the future
    const data = await this._call(
      '/rest/secure/angelbroking/historical/v1/getCandleData',
      { exchange, symboltoken: String(token), interval, fromdate: from, todate: to },
      'candle',
      this.candleGapMs
    );
    return this._normalizeCandles(data);
  }

  async fetchSessionCandles(symbol, day, unit = 'minutes', interval = 1) {
    if (!(await this.ensureSession())) return null;
    await this.ensureInstruments();
    const token = this.getInstrumentToken(String(symbol || '').toUpperCase());
    if (!token) return null;
    return this._candles('NSE', token, this._interval(unit, interval), `${day} 09:15`, `${day} 15:30`);
  }

  async fetchIntradayCandles(symbol, unit = 'minutes', interval = 3) {
    return this.fetchSessionCandles(symbol, istDateStr(Date.now()), unit, interval);
  }

  /** Daily candles for a stock or a futures contract key; futures also get each day's open interest. */
  async fetchDailyCandlesByKey(key, from, to) {
    if (!(await this.ensureSession())) return null;
    await this.ensureInstruments();
    const k = String(key || '').toUpperCase();
    const token = this.getInstrumentToken(k);
    if (!token) return null;
    const exchange = k.startsWith('NFO:') ? 'NFO' : 'NSE';
    const candles = await this._candles(exchange, token, 'ONE_DAY', `${from} 09:00`, `${to} 15:30`);
    if (!candles || exchange !== 'NFO') return candles;
    try {
      const oiRows = await this._call(
        '/rest/secure/angelbroking/historical/v1/getOIData',
        { exchange, symboltoken: String(token), interval: 'ONE_DAY', fromdate: `${from} 09:00`, todate: `${to} 15:30` },
        'candle',
        this.candleGapMs
      );
      const byDay = new Map();
      for (const r of Array.isArray(oiRows) ? oiRows : []) {
        const t = Array.isArray(r) ? r[0] : r.time || r.timestamp;
        const oi = Number(Array.isArray(r) ? r[1] : r.oi ?? r.openInterest);
        if (t && oi > 0) byDay.set(istDateStr(Date.parse(t)), oi);
      }
      for (const c of candles) c.oi = byDay.get(istDateStr(c.ts)) || 0;
    } catch (err) {
      if (err.status === 429 || err.status === 401) throw err;
      // no open-interest history for this contract: the candles stand without it
    }
    return candles;
  }

  async fetchOneDayCandles(symbol, interval = 5, { ttlMs = 45000 } = {}) {
    if (!(await this.ensureSession())) return null;
    const sym = String(symbol || '').trim().toUpperCase();
    if (!sym) return null;
    const cacheKey = `${sym}:${interval}`;
    const cached = this.candleCache.get(cacheKey);
    if (cached && Date.now() - cached.at < ttlMs) return cached.data;
    if (this.candleInFlight.has(cacheKey)) return this.candleInFlight.get(cacheKey);
    const work = (async () => {
      try {
        await this.ensureInstruments();
        const token = this.getInstrumentToken(sym);
        if (!token) return null;
        const iv = this._interval('minutes', interval);
        const today = istDateStr(Date.now());
        let candles = await this._candles('NSE', token, iv, `${today} 09:15`, `${today} 15:30`).catch(() => null);
        if (!candles || !candles.length) {
          for (const back of [3, 10]) {
            const hist = await this._candles('NSE', token, iv, `${istDateStr(Date.now() - back * 86400000)} 09:15`, `${today} 15:30`);
            if (hist && hist.length) {
              const last = istDateStr(hist[hist.length - 1].ts);
              candles = hist.filter(b => istDateStr(b.ts) === last);
              if (candles.length) break;
            }
          }
        }
        if (candles && candles.length) {
          this.candleCache.set(cacheKey, { data: candles, at: Date.now() });
          return candles;
        }
        return cached?.data || null;
      } catch {
        return cached?.data || null;
      } finally {
        this.candleInFlight.delete(cacheKey);
      }
    })();
    this.candleInFlight.set(cacheKey, work);
    return work;
  }

  async fetchOneDayCandlesBatch(symbols = [], interval = 5, { ttlMs = 45000, delayMs = 0 } = {}) {
    const out = new Map();
    if (!Array.isArray(symbols) || !symbols.length || !(await this.ensureSession())) return out;
    await this.ensureInstruments();
    const unique = [...new Set(symbols.map(s => String(s || '').trim().toUpperCase()).filter(Boolean))];
    for (const sym of unique) {
      if (this.pauses.candle > Date.now()) break;
      const bars = await this.fetchOneDayCandles(sym, interval, { ttlMs });
      if (bars && bars.length) out.set(sym, bars);
      if (delayMs > 0) await sleep(delayMs);
    }
    return out;
  }

  // --------------------------------------------------------------------------------------------- option chain
  /** Each option's open interest as last seen per session day, so today's OI can be set against yesterday's close. */
  _optionOiStore() {
    if (this._optOi) return this._optOi;
    this._optOiFile = path.join(path.dirname(this.instrumentsFile), `${this.provider}-option-oi.json`);
    try {
      this._optOi = JSON.parse(fs.readFileSync(this._optOiFile, 'utf8'));
    } catch {
      this._optOi = { days: {} };
    }
    return this._optOi;
  }

  _saveOptionOi() {
    const st = this._optionOiStore();
    const days = Object.keys(st.days).sort();
    for (const d of days.slice(0, Math.max(0, days.length - 4))) delete st.days[d]; // the last four sessions are plenty
    try {
      fs.writeFileSync(`${this._optOiFile}.tmp`, JSON.stringify(st));
      fs.renameSync(`${this._optOiFile}.tmp`, this._optOiFile);
    } catch {
      // kept in memory
    }
  }

  _prevOi(token, day) {
    const st = this._optionOiStore();
    const prior = Object.keys(st.days).filter(d => d < day).sort();
    for (let i = prior.length - 1; i >= 0; i--) {
      const v = st.days[prior[i]][token];
      if (Number.isFinite(v)) return v;
    }
    return null;
  }

  /**
   * Yesterday's closing OI for option contracts not seen on an earlier day, from Angel's daily OI history (one request each, at
   * the candle pace). At most `max` per call, so a first day fills in over a few rounds instead of holding the queue.
   */
  async _fillPrevOi(tokens, day, max = 16) {
    const st = this._optionOiStore();
    const need = tokens.filter(t => this._prevOi(t, day) === null).slice(0, max);
    if (!need.length) return 0;
    const from = istDateStr(Date.parse(`${day}T12:00:00+05:30`) - 10 * 86400000);
    let n = 0;
    for (const token of need) {
      if ((this.pauses.candle || 0) > Date.now()) break;
      try {
        const rows = await this._call(
          '/rest/secure/angelbroking/historical/v1/getOIData',
          { exchange: 'NFO', symboltoken: String(token), interval: 'ONE_DAY', fromdate: `${from} 09:00`, todate: `${day} 15:30` },
          'candle',
          this.candleGapMs
        );
        let best = null;
        for (const r of Array.isArray(rows) ? rows : []) {
          const t = Array.isArray(r) ? r[0] : r.time || r.timestamp;
          const oi = Number(Array.isArray(r) ? r[1] : r.oi ?? r.openInterest);
          const d = t ? istDateStr(Date.parse(t)) : '';
          if (d && d < day && oi >= 0 && (!best || d > best.d)) best = { d, oi };
        }
        if (best) {
          (st.days[best.d] = st.days[best.d] || {})[token] = best.oi;
          n++;
        }
      } catch (err) {
        if (err.status === 429 || err.status === 401) break;
      }
    }
    if (n) this._saveOptionOi();
    return n;
  }

  /**
   * The option chain of a stock around `ltp`: the expiry with at least `minDte` days to go, `width` strikes either side of the
   * money, calls and puts, with quotes (price, bid / ask, OI, volume) and yesterday's OI where known.
   */
  async fetchOptionChain(symbol, { ltp, nowMs = Date.now(), minDte = 5, width = 7, slot = null } = {}) {
    if (!(await this.ensureSession())) return null;
    await this.ensureInstruments();
    const sym = String(symbol || '').toUpperCase();
    const list = this.optionsBySymbol.get(sym) || [];
    if (!list.length || !(ltp > 0)) return null;
    const exps = [...new Set(list.map(o => o.expiry))].sort((a, b) => a - b);
    // slot 'near': the nearest expiry still trading; 'next': the one after it; none: the first with `minDte` days left
    const live = exps.filter(e => e > nowMs);
    const expiry = slot === 'near' ? live[0] : slot === 'next' ? live[1] : exps.find(e => e - nowMs >= minDte * 86400000) || exps[exps.length - 1];
    if (!expiry) return null;
    const legs = list.filter(o => o.expiry === expiry);
    const strikes = [...new Set(legs.map(o => o.strike))].sort((a, b) => a - b);
    if (!strikes.length) return null;
    const ai = strikes.reduce((b, k, i) => (Math.abs(k - ltp) < Math.abs(strikes[b] - ltp) ? i : b), 0);
    const keep = new Set(strikes.slice(Math.max(0, ai - width), ai + width + 1));
    const use = legs.filter(o => keep.has(o.strike));
    const raw = await this._quoteRaw('NFO', use.map(o => o.token));
    const byTok = new Map(raw.map(r => [String(r.symbolToken), r]));
    let day = '';
    for (const r of raw) {
      const t = parseAngelTime(r.exchTradeTime) || parseAngelTime(r.exchFeedTime);
      const d = t ? istDateStr(t) : '';
      if (d > day) day = d;
    }
    day = day || istDateStr(nowMs);
    // today's OI, kept for tomorrow; yesterday's, from the store or Angel's history for the contracts near the money
    const st = this._optionOiStore();
    const rec = (st.days[day] = st.days[day] || {});
    for (const r of raw) if (Number(r.opnInterest) >= 0) rec[String(r.symbolToken)] = Number(r.opnInterest);
    const nearToks = use.filter(o => Math.abs(strikes.indexOf(o.strike) - ai) <= 3).map(o => o.token);
    await this._fillPrevOi(nearToks, day).catch(() => 0);
    this._saveOptionOi();
    const leg = o => {
      const q = o && byTok.get(o.token);
      if (!q || !(Number(q.ltp) > 0)) return null;
      return {
        sym: o.tradingSymbol,
        token: o.token,
        ltp: Number(q.ltp),
        bid: Number(q.depth?.buy?.[0]?.price) || null,
        ask: Number(q.depth?.sell?.[0]?.price) || null,
        oi: Number(q.opnInterest || 0),
        prevOi: this._prevOi(o.token, day),
        vol: Number(q.tradeVolume || 0),
        iv: null,
        delta: null,
      };
    };
    const rows = [...keep].sort((a, b) => a - b).map(k => ({
      strike: k,
      ce: leg(use.find(o => o.strike === k && o.type === 'CE')),
      pe: leg(use.find(o => o.strike === k && o.type === 'PE')),
    }));
    return { source: this.provider, expiry: istDateStr(expiry), expiryMs: expiry, lot: use[0]?.lot || null, asof: Date.now(), day, strikes: rows };
  }

  // ---------------------------------------------------------------------------------------------- live feed
  async _pollStreamOnce() {
    if (!this._streamActive || this._streamInFlight || !this.wsWantedSymbols.length) return;
    this._streamInFlight = true;
    try {
      if (!(await this.ensureSession())) return;
      const quotes = await this._equityQuotes(this.wsWantedSymbols);
      const ticks = {};
      let count = 0;
      for (const q of Object.values(quotes)) {
        const aggr = this.aggressor.update(q.symbol, { ltp: q.ltp, vtt: q.volume || null, bid: q.depth?.buy?.[0]?.price ?? null, ask: q.depth?.sell?.[0]?.price ?? null, ts: q.ts });
        ticks[q.symbol] = {
          symbol: q.symbol,
          ltp: q.ltp,
          prev: q.prev || undefined,
          chg_pct: q.chg_pct,
          open: q.open || undefined,
          high: q.high || undefined,
          low: q.low || undefined,
          volume: q.volume || undefined,
          vwap: q.vwap || undefined,
          oi: q.oi || undefined,
          tbq: q.tbq,
          tsq: q.tsq,
          book_buy_pct: q.book_buy_pct !== null ? q.book_buy_pct : undefined,
          aggr_buy_pct: aggr?.reliable ? aggr.buyPct : undefined,
          aggr_delta: aggr?.reliable ? aggr.delta : undefined,
          aggr_samples: aggr?.samples,
          aggr_coverage_pct: aggr?.coveragePct,
          imb: q.imb !== null ? q.imb : undefined,
          ltt: q.ltt || undefined,
          depth: q.depth,
        };
        count++;
      }
      let futCount = 0;
      if (Date.now() - this._lastFutAt >= this.futPollMs) {
        this._lastFutAt = Date.now();
        futCount = await this._pollFutures();
      }
      if (count > 0) this.lastTickAt = Date.now();
      if ((count > 0 || futCount > 0) && typeof this.onTickCallback === 'function') {
        this.onTickCallback(ticks, this.marketStatus, { futures: futCount });
      }
    } catch {
      // _call keeps the reason in lastError and sets the rate-limit pause
    } finally {
      this._streamInFlight = false;
      if (this._streamActive) {
        const open = Boolean(getMarketStatus().open);
        const wait = Math.max(open ? this.pollIntervalMs : Math.max(this.pollIntervalMs, 60000), this.pauses.quote > Date.now() ? this.pauses.quote - Date.now() + 1000 : 0);
        this._streamTimer = setTimeout(() => {
          this._pollStreamOnce().catch(() => {});
        }, wait);
      }
    }
  }

  /** Near and next-month futures of the listed stocks, for their open interest. */
  async _pollFutures() {
    const tokenToKey = new Map();
    for (const sym of this.wsWantedSymbols) {
      for (const f of this.activeFutures(sym)) {
        tokenToKey.set(String(f.instrumentToken), { key: f.key, sym });
      }
    }
    if (!tokenToKey.size) return 0;
    let n = 0;
    try {
      const rows = await this._quoteRaw('NFO', [...tokenToKey.keys()]);
      for (const r of rows) {
        const meta = tokenToKey.get(String(r.symbolToken));
        const oi = Number(r.opnInterest);
        if (!meta || !(oi > 0)) continue;
        const prevOi = Number(r.prevOpnInterest); // Sahi sends yesterday's OI with every quote; Angel does not
        this.futureTicks.set(meta.key, { sym: meta.sym, oi, prevOi: prevOi > 0 ? prevOi : null, ltp: Number(r.ltp) || null, cp: Number(r.close) || null, ts: parseAngelTime(r.exchFeedTime) || Date.now() });
        n++;
      }
    } catch {
      // the next round tries again
    }
    return n;
  }

  async startWebSocket(symbols = [], onTick) {
    if (!(await this.ensureSession())) return false;
    this.onTickCallback = onTick;
    await this.ensureInstruments();
    const syms = [...new Set(symbols.map(s => String(s || '').toUpperCase().trim()).filter(s => this.instrumentBySymbol.has(s)))].slice(0, 500);
    if (!syms.length) return false;
    this.futureSymByKey.clear();
    for (const sym of syms) for (const f of this.activeFutures(sym)) this.futureSymByKey.set(f.key, sym);
    this.wsWantedSymbols = syms;
    this.stopWebSocket(false);
    this._streamActive = true;
    this.wsConnected = true;
    this._lastFutAt = 0;
    this._pollStreamOnce().catch(() => {});
    return true;
  }

  stopWebSocket(clearWanted = true) {
    this._streamActive = false;
    clearTimeout(this._streamTimer);
    this._streamTimer = null;
    this.wsConnected = false;
    if (clearWanted) this.wsWantedSymbols = [];
  }

  // ----------------------------------------------------------------------------------------------- status
  getStatus() {
    const remaining = this.expiresAt > 0 ? Math.max(0, this.expiresAt - Date.now()) : null;
    return {
      provider: this.provider,
      configured: this.isConfigured(),
      hasApiKey: Boolean(this.apiKey),
      apiKeyPreview: this.apiKey ? `${this.apiKey.slice(0, 3)}…${this.apiKey.slice(-2)}` : '',
      connected: this.isConnected(),
      hasToken: Boolean(this.jwt),
      tokenType: 'angel_session',
      tokenExpired: this.isTokenExpired() && Boolean(this.jwt),
      authFailed: this.authFailed,
      expiresAt: this.expiresAt || null,
      expiresInHours: remaining !== null ? Number((remaining / 3600000).toFixed(1)) : null,
      expiresInDays: remaining !== null ? Math.floor(remaining / 86400000) : null,
      feedMode: 'angel_poll',
      pollIntervalMs: this.pollIntervalMs,
      user: this.userProfile ? { userId: this.clientCode, userName: '', email: '' } : null,
      issuedAt: this.issuedAt || null,
      wsConnected: this.wsConnected,
      lastTickAt: this.lastTickAt || null,
      instrumentsMapped: this.instrumentBySymbol.size,
      futuresMapped: this.futuresBySymbol.size,
      futuresLive: this.futureTicks.size,
      marketStatus: this.marketStatus,
      lastError: this.lastError,
    };
  }
}

module.exports = { AngelClient, totp, base32Decode, parseAngelExpiry, parseAngelTime };
