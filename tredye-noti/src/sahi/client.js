'use strict';

/**
 * Sahi market-data provider for Trade Easy Flow.
 *
 * It is an Angel One client with a different source. Everything that turns prices into the terminal (the polling loop, the
 * order-flow tracker, futures open interest, candle caching and rate-limit pauses) is the Angel client's own code; this class
 * only replaces where the data comes from:
 *   - session   a Sahi API key (Settings page) minted into a Bearer token that lasts until 06:00 IST
 *   - instruments  Sahi's public scrip master: every NSE stock plus its stock futures, by Sahi's numeric id
 *   - quotes    GET /v1/marketdata/quotes, 100 stocks a request (price, volume, depth, open interest), 1 request a second
 *   - candles   GET /v1/marketdata/candles, 1m to 1d, with open interest for futures
 * The quotes are reshaped into Angel's raw form so the Angel code above them is untouched.
 *
 * It only reads market data. It never places an order, although the key may be allowed to.
 */

const path = require('node:path');
const { AngelClient } = require('../angel/client');
const sahi = require('./index');
const { IST_OFFSET_MS, istDateStr } = require('../market/quote-utils');

const API_BASE = 'https://direct.sahi.com';
const SCRIP_MASTER_URL = 'https://assets.sahi.com/external/instruments.csv';
const QUOTE_BATCH = 100; // Sahi: at most 100 instruments a request
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SIZE = { ONE_MINUTE: '1m', THREE_MINUTE: '3m', FIVE_MINUTE: '5m', FIFTEEN_MINUTE: '15m', THIRTY_MINUTE: '30m', ONE_HOUR: '1h', ONE_DAY: '1d' };
const TEST_UNDERLYING = /NSETEST$/;
const sleep = ms => new Promise(r => setTimeout(r, ms));

class SahiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'SahiError';
    this.status = status;
    this.code = code;
  }
}

const rupees = paise => (paise === null || paise === undefined ? 0 : Number(paise) / 100);

/** epoch ms -> "23-Dec-2026 15:29:59" in IST, the form the Angel quote code reads its times in. */
function angelTimeString(ms) {
  if (!(ms > 0)) return '';
  const d = new Date(ms + IST_OFFSET_MS);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}-${MON[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function isoIst(ms) {
  const d = new Date(ms + IST_OFFSET_MS);
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}+0530`;
}

/** One Sahi quote -> the raw form of an Angel FULL quote (same field names), so Angel's normaliser reads it as is. */
function toAngelRaw(id, q) {
  if (!q) return null;
  const level = l => ({ price: rupees(l.price), quantity: Number(l.qty || 0) });
  const ltt = Number(q.last_trade_time || 0);
  return {
    symbolToken: String(id),
    ltp: rupees(q.last_trade_price),
    close: rupees(q.prev_close_price),
    open: rupees(q.open_price),
    high: rupees(q.high_price),
    low: rupees(q.low_price),
    tradeVolume: Number(q.volume_today || 0),
    avgPrice: rupees(q.average_price),
    opnInterest: Number(q.open_interest || 0),
    prevOpnInterest: q.prev_open_interest === null || q.prev_open_interest === undefined ? null : Number(q.prev_open_interest),
    totBuyQuant: Number(q.total_buy_qty || 0),
    totSellQuant: Number(q.total_sell_qty || 0),
    depth: { buy: (q.best_buys || []).map(level), sell: (q.best_sells || []).map(level) },
    exchTradeTime: angelTimeString(ltt),
    exchFeedTime: angelTimeString(ltt),
  };
}

/** Stocks and stock futures out of Sahi's scrip master (CSV text). */
function parseScripMaster(text, splitCsvLine) {
  const lines = text.split(/\r?\n/);
  const head = splitCsvLine(lines[0] || '').map(h => h.trim());
  const col = Object.fromEntries(head.map((h, i) => [h, i]));
  for (const need of ['id', 'symbol', 'series', 'exchange', 'segment', 'instrument_type', 'underlying_symbol', 'expiry_date', 'lot_size', 'token', 'isin', 'company_name']) {
    if (!(need in col)) throw new Error(`the scrip master has no "${need}" column`);
  }
  const eq = new Map();
  const futs = new Map();
  for (let i = 1; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln || !ln.includes(',NSE,')) continue;
    const f = splitCsvLine(ln);
    if (f[col.exchange] !== 'NSE') continue;
    const id = String(Number(f[col.id]) || '');
    if (!id) continue;
    if (f[col.segment] === 'NSE' && f[col.series] === 'EQ') {
      const sym = String(f[col.symbol] || '').trim().toUpperCase();
      if (!sym || eq.has(sym)) continue;
      eq.set(sym, {
        sym,
        key: `NSE:${sym}`,
        instrumentToken: id,
        exchangeToken: String(f[col.token] || id),
        name: f[col.company_name] || sym,
        isin: f[col.isin] || '',
        lotSize: Number(f[col.lot_size] || 1) || 1,
      });
    } else if (f[col.segment] === 'NFO' && f[col.instrument_type] === 'FUTSTK') {
      const under = String(f[col.underlying_symbol] || '').toUpperCase().trim();
      const m = /^(\d{1,2})-(\d{1,2})-(\d{4})$/.exec(String(f[col.expiry_date] || '').trim());
      if (!under || !m || TEST_UNDERLYING.test(under)) continue;
      const expiry = Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]), 10, 0, 0); // 15:30 IST, when the contract stops trading
      const tradingSymbol = String(f[col.symbol]).toUpperCase();
      const list = futs.get(under) || [];
      list.push({ key: `NFO:${tradingSymbol}`, tradingSymbol, instrumentToken: id, expiry, lot: Number(f[col.lot_size] || 1) || 1 });
      futs.set(under, list);
    }
  }
  for (const list of futs.values()) list.sort((a, b) => a.expiry - b.expiry);
  return { eq, futs };
}

class SahiClient extends AngelClient {
  constructor(options = {}) {
    const dir = options.dataDir || path.join(process.cwd(), 'data');
    super({
      // Angel's own fields are unused here (login is replaced); they only need to be non-empty
      apiKey: 'sahi',
      clientCode: 'sahi',
      mpin: 'sahi',
      totpSecret: 'sahi',
      sessionFile: path.join(dir, 'sahi-session.unused'),
      instrumentsFile: options.instrumentsFile || path.join(dir, 'sahi-instruments-map.json'), // never the Angel file
      quoteGapMs: 1250, // Sahi: 1 quotes request a second (a little more, so network jitter never lands two inside one second)
      candleGapMs: 500, // Sahi: 2 candle requests a second, 250 a minute
      ...options,
    });
    this.provider = 'sahi';
  }

  // ------------------------------------------------------------------------------------------------ session
  isConfigured() {
    return sahi.isConfigured();
  }

  loadSavedSession() {} // the token is minted from the saved key; nothing is kept on disk

  saveSession() {}

  clearToken() {
    sahi.invalidateToken();
    this.expiresAt = 0;
    this.authFailed = false;
  }

  isTokenExpired() {
    return !sahi.hasLiveToken();
  }

  isConnected() {
    return sahi.hasLiveToken() && !this.authFailed;
  }

  async login({ force = false } = {}) {
    const wait = this._nextLoginAt - Date.now();
    // after a refusal the background feed waits before asking again (Sahi allows 100 tokens a day), and while it waits it keeps
    // saying why; a person pressing a button (force) always gets a fresh answer
    if (wait > 0 && !force) throw new SahiError(this._lastLoginError || `Sahi login is paused for ${Math.ceil(wait / 1000)} s.`, 429, 'LOGIN_PAUSED');
    try {
      const t = await sahi.ensureToken();
      this.expiresAt = t.expiresAtMs;
      this.issuedAt = Date.now();
      this.authFailed = false;
      this.lastError = null;
      this._lastLoginError = null;
      this._nextLoginAt = 0;
      this.userProfile = { userId: 'sahi', user_id: 'sahi' };
      return true;
    } catch (err) {
      this._nextLoginAt = Date.now() + 120000; // a refused mint is not retried for 2 minutes
      this.lastError = `Sahi: ${err.message}`;
      this._lastLoginError = this.lastError;
      throw new SahiError(this.lastError, err.status || 401, 'LOGIN_REFUSED');
    }
  }

  async ensureSession(force = false) {
    if (this.isConnected()) return true;
    if (!this.isConfigured()) {
      this.lastError = 'No Sahi API key saved: add it in Settings.';
      return false;
    }
    try {
      return await this.login({ force });
    } catch (err) {
      this.lastError = err.message;
      return false;
    }
  }

  // ------------------------------------------------------------------------------------------------- requests
  /** The Angel client's POST helper is not used here: every Sahi call goes through _get. */
  async _call() {
    throw new SahiError('internal: the Angel request path is not available in the Sahi client', 500, 'INTERNAL');
  }

  async _get(pathname, params, gate, gapMs, retried = false, waits = 0) {
    // Sahi's pauses are seconds long: a short one is waited out (up to 3 times a call) rather than failing the whole request
    const pause = (this.pauses[gate] || 0) - Date.now();
    if (pause > 0) {
      if (pause > 10000 || waits >= 3) throw new SahiError('Sahi asked us to slow down; waiting.', 429, 'RATE');
      await sleep(pause + 200);
      return this._get(pathname, params, gate, gapMs, retried, waits + 1);
    }
    if (!(await this.ensureSession())) throw new SahiError(this.lastError || 'Not connected to Sahi', 401, 'NO_SESSION');
    await this._gate(gate, gapMs);
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (Array.isArray(v)) v.forEach(x => qs.append(k, String(x)));
      else if (v !== undefined && v !== null) qs.append(k, String(v));
    }
    let res;
    try {
      res = await this.fetchImpl(`${API_BASE}${pathname}?${qs}`, {
        headers: { Authorization: `Bearer ${sahi.tokenValue() || ''}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(25000),
      });
    } catch (err) {
      this.lastError = `Sahi request failed: ${err.message}`;
      throw new SahiError(this.lastError, 0, 'NETWORK');
    }
    const body = await res.json().catch(() => null);
    const msg = String(body?.message || `HTTP ${res.status}`).slice(0, 200);
    if (res.status === 429) {
      const wait = Math.min(120, Math.max(2, Number(res.headers.get('retry-after')) || (gate === 'candle' ? 8 : 5)));
      this.pauses[gate] = Date.now() + wait * 1000;
      this.lastError = `Sahi ${gate} rate limit reached; pausing ${wait} s.`;
      if (wait <= 10 && waits < 3) return this._get(pathname, params, gate, gapMs, retried, waits + 1); // waits it out above
      throw new SahiError(this.lastError, 429, 'RATE');
    }
    if (res.status === 401) {
      sahi.invalidateToken(); // revoked or expired: mint a fresh one, once
      if (!retried) return this._get(pathname, params, gate, gapMs, true, waits);
      this.authFailed = true;
      this._nextLoginAt = Date.now() + 300000; // a key Sahi keeps refusing is not re-minted on every poll (100 tokens a day)
      this.lastError = `Sahi rejected the token: ${msg}`;
      throw new SahiError(this.lastError, 401, 'AUTH');
    }
    if (!res.ok || !body) {
      this.lastError = `Sahi: ${msg}`;
      throw new SahiError(this.lastError, res.status, body?.code || '');
    }
    this.lastError = null;
    return body;
  }

  // ----------------------------------------------------------------------------------------------- instruments
  async ensureInstruments(force = false) {
    if (!force && this.instrumentBySymbol.size > 100 && Date.now() - this.instrumentsLoadedAt < 18 * 3600 * 1000) return;
    try {
      const res = await this.fetchImpl(SCRIP_MASTER_URL, { signal: AbortSignal.timeout(120000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { eq, futs } = parseScripMaster(await res.text(), sahi.splitCsvLine);
      if (eq.size < 500) throw new Error('the instrument list had too few NSE stocks');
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
      this.lastError = `Sahi instrument list: ${err.message}`;
    }
  }

  // ------------------------------------------------------------------------------------------------- quotes
  /** Quotes for Sahi ids, 100 a request, as raw Angel-shaped rows. */
  async _quoteRaw(_exchange, tokens) {
    const out = [];
    for (let i = 0; i < tokens.length; i += QUOTE_BATCH) {
      const chunk = tokens.slice(i, i + QUOTE_BATCH);
      const body = await this._get('/v1/marketdata/quotes', { i: chunk }, 'quote', this.quoteGapMs);
      for (const id of chunk) {
        const row = toAngelRaw(id, body?.data?.[String(id)]);
        if (row) out.push(row);
      }
    }
    return out;
  }

  // ------------------------------------------------------------------------------------------------- candles
  /** Candles for one Sahi id, as {ts, iso, o, h, l, c, v, oi}. `from` / `to` are "YYYY-MM-DD HH:MM" in IST, as in the Angel client. */
  async _candles(_exchange, token, interval, from, to, { oi = false } = {}) {
    const size = SIZE[interval];
    if (!size) return null; // Sahi has no 10-minute candles
    const fromMs = Date.parse(`${from.replace(' ', 'T')}:00+05:30`);
    let toMs = Date.parse(`${to.replace(' ', 'T')}:00+05:30`);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;
    if (fromMs > Date.now()) return null; // before the open there is nothing yet
    // a daily bar may be stamped at midnight IST, before the 09:00 the Angel-style callers ask from: start the window at midnight
    const lowerMs = size === '1d' ? Math.floor((fromMs + IST_OFFSET_MS) / 86400000) * 86400000 - IST_OFFSET_MS : fromMs;
    let rows = [];
    for (let page = 0; page < 6; page++) {
      const body = await this._get(
        '/v1/marketdata/candles',
        { instrument_id: token, size, from: lowerMs, to: toMs, include_partial: size !== '1d', oi: oi ? 'true' : undefined },
        'candle',
        this.candleGapMs
      );
      const got = Array.isArray(body?.candles) ? body.candles : [];
      rows = got.concat(rows);
      if (!body?.has_more || !got.length) break;
      toMs = Number(got[0][0]) - 1; // at most 2500 a request, newest first kept: step back for the older ones
    }
    const out = rows
      .map(c => ({ ts: Number(c[0]) || 0, iso: isoIst(Number(c[0]) || 0), o: rupees(c[1]), h: rupees(c[2]), l: rupees(c[3]), c: rupees(c[4]), v: Number(c[5] || 0), oi: Number(c[6] || 0) }))
      .filter(b => b.ts >= lowerMs && b.o > 0 && b.c > 0)
      .sort((a, b) => a.ts - b.ts);
    return out.length ? out : null;
  }

  /** Daily candles for a stock or a futures contract key; futures also get each day's open interest, in the same request. */
  async fetchDailyCandlesByKey(key, from, to) {
    if (!(await this.ensureSession())) return null;
    await this.ensureInstruments();
    const k = String(key || '').toUpperCase();
    const id = this.getInstrumentToken(k);
    if (!id) return null;
    const fut = k.startsWith('NFO:');
    const candles = await this._candles(fut ? 'NFO' : 'NSE', id, 'ONE_DAY', `${from} 09:00`, `${to} 15:30`, { oi: fut });
    if (candles) for (const c of candles) c.day = istDateStr(c.ts);
    return candles;
  }

  // --------------------------------------------------------------------------------------------- option chain
  /** Sahi's whole chain for a stock and expiry in one request: price, bid / ask, OI and yesterday's OI, volume, IV, Greeks. */
  async fetchOptionChain(symbol, { ltp, nowMs = Date.now(), minDte = 5, width = 7, slot = null } = {}) {
    if (!(await this.ensureSession())) return null;
    await this.ensureInstruments();
    const sym = String(symbol || '').toUpperCase();
    const id = this.instrumentBySymbol.get(sym)?.instrumentToken;
    if (!id) return null;
    const day = istDateStr(nowMs);
    this._expiries = this._expiries || new Map();
    let ex = this._expiries.get(sym);
    if (!ex || ex.day !== day) {
      const body = await this._get('/v1/marketdata/optionchain/expiries', { underlying_id: id }, 'optexp', 220);
      ex = { day, list: (body?.expiries || []).filter(Boolean).sort() };
      this._expiries.set(sym, ex);
    }
    const expMs = e => Date.parse(`${e}T15:30:00+05:30`);
    // slot 'near': the nearest expiry still trading; 'next': the one after it; none: the first with `minDte` days left
    const live = ex.list.filter(e => expMs(e) > nowMs);
    const expiry = slot === 'near' ? live[0] : slot === 'next' ? live[1] : ex.list.find(e => expMs(e) - nowMs >= minDte * 86400000) || ex.list[ex.list.length - 1];
    if (!expiry) return null;
    const body = await this._get('/v1/marketdata/optionchain', { underlying_id: id, expiry }, 'optchain', 520);
    const under = rupees(body?.last_price) || ltp;
    const all = (body?.strikes || []).map(r => ({ k: rupees(r.strike), ce: r.ce, pe: r.pe })).filter(r => r.k > 0).sort((a, b) => a.k - b.k);
    if (!all.length) return null;
    const ref = ltp > 0 ? ltp : under;
    const ai = all.reduce((b, r, i) => (Math.abs(r.k - ref) < Math.abs(all[b].k - ref) ? i : b), 0);
    const leg = (x, k, type) => {
      if (!x || !(Number(x.last_trade_price) > 0)) return null;
      return {
        sym: `${sym} ${k} ${type}`,
        token: String(x.instrument_id || ''),
        ltp: rupees(x.last_trade_price),
        bid: rupees(x.top_bid_price) || null,
        ask: rupees(x.top_ask_price) || null,
        oi: Number(x.open_interest || 0),
        prevOi: x.prev_open_interest === null || x.prev_open_interest === undefined ? null : Number(x.prev_open_interest),
        vol: Number(x.volume_today || 0),
        iv: Number(x.implied_volatility) > 0 ? Number(x.implied_volatility) / 100 : null,
        delta: Number.isFinite(Number(x.greeks?.delta)) && x.greeks?.delta !== null ? Number(x.greeks.delta) : null,
      };
    };
    const rows = all.slice(Math.max(0, ai - width), ai + width + 1).map(r => ({ strike: r.k, ce: leg(r.ce, r.k, 'CE'), pe: leg(r.pe, r.k, 'PE') }));
    const lot = (this.futuresBySymbol.get(sym) || [])[0]?.lot || null;
    // the session the prices are from (on a holiday or before the open: the last trading day), from the latest trade time
    let last = 0;
    for (const r of all) for (const x of [r.ce, r.pe]) if (x && Number(x.last_trade_time) > last) last = Number(x.last_trade_time);
    return { source: 'sahi', expiry, expiryMs: expMs(expiry), lot, asof: Date.now(), day: last ? istDateStr(last) : day, strikes: rows };
  }

  // ----------------------------------------------------------------------------------------------- status
  getStatus() {
    const base = super.getStatus();
    const st = sahi.status();
    const exp = st.expiresAt ? Date.parse(st.expiresAt) : null;
    const remaining = exp ? Math.max(0, exp - Date.now()) : null;
    return {
      ...base,
      provider: 'sahi',
      configured: st.configured,
      hasApiKey: st.configured,
      apiKeyPreview: st.keyId || '',
      connected: this.isConnected(),
      hasToken: sahi.hasLiveToken(),
      tokenType: 'sahi_token',
      tokenExpired: false,
      expiresAt: exp,
      expiresInHours: remaining !== null ? Number((remaining / 3600000).toFixed(1)) : null,
      expiresInDays: remaining !== null ? Math.floor(remaining / 86400000) : null,
      feedMode: 'sahi_poll',
      user: this.userProfile ? { userId: 'sahi', userName: '', email: '' } : null,
    };
  }
}

module.exports = { SahiClient, SahiError, toAngelRaw, parseScripMaster, angelTimeString, isoIst };
