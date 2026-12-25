'use strict';

/**
 * Sahi support for the Order Block terminal.
 *
 *  - instrument ids: Sahi's public scrip master (assets.sahi.com, no login) maps every NSE stock to the numeric id the
 *    web terminal uses in its links (web.sahi.com/trade?instrument_id=<id>). That is all the redirect needs.
 *  - API key: optional. The key id and secret are kept on this machine (data/sahi-config.json, owner-only, git-ignored),
 *    never sent back to the browser, and can be checked against Sahi's token endpoint from the Settings page.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.SAHI_DATA_DIR || path.join(__dirname, '..', '..', 'data'); // the override is for tests
const CONFIG_FILE = path.join(DATA_DIR, 'sahi-config.json');
const MAP_FILE = path.join(DATA_DIR, 'sahi-instruments.json');
const CSV_URL = 'https://assets.sahi.com/external/instruments.csv';
const TOKEN_URL = 'https://apis.sahi.com/api/v1/apikeys/token';
const MAP_MAX_AGE_MS = 20 * 3600 * 1000; // the file is rebuilt daily; ids are stable, so a day-old map is fine

let idBySymbol = null; // { RELIANCE: 12027, ... } NSE cash stocks
let mapMeta = { count: 0, fetchedAt: null, error: null };
let token = null; // { value, expiresAt } kept in memory only
let lastTest = null; // { ok, at, error? }

function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

// ───────────────────────── instrument ids ─────────────────────────

function splitCsvLine(line) {
  if (!line.includes('"')) return line.split(',');
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/** NSE cash stocks only: exchange NSE, segment NSE, series EQ. Columns are read by header name, as Sahi asks. */
function parseInstruments(csv) {
  const lines = csv.split(/\r?\n/);
  const head = splitCsvLine(lines[0] || '').map((h) => h.trim());
  const col = Object.fromEntries(head.map((h, i) => [h, i]));
  for (const need of ['id', 'symbol', 'series', 'exchange', 'segment']) {
    if (!(need in col)) throw new Error(`instrument file has no "${need}" column`);
  }
  const map = {};
  for (let i = 1; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln || !ln.includes(',NSE,NSE,')) continue; // cheap pre-filter before the real parse
    const f = splitCsvLine(ln);
    if (f[col.exchange] !== 'NSE' || f[col.segment] !== 'NSE' || f[col.series] !== 'EQ') continue;
    const id = Number(f[col.id]);
    const sym = String(f[col.symbol] || '').trim().toUpperCase();
    if (sym && Number.isInteger(id) && id > 0) map[sym] = id;
  }
  return map;
}

function loadCachedMap() {
  try {
    const j = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8'));
    if (j && j.map && typeof j.map === 'object') {
      idBySymbol = j.map;
      mapMeta = { count: Object.keys(j.map).length, fetchedAt: j.fetchedAt || null, error: null };
      return j.fetchedAt ? Date.parse(j.fetchedAt) : 0;
    }
  } catch {
    /* no cache yet */
  }
  return 0;
}

async function refreshInstruments({ force = false } = {}) {
  const cachedAt = idBySymbol ? Date.parse(mapMeta.fetchedAt || 0) || 0 : loadCachedMap();
  if (!force && idBySymbol && Date.now() - cachedAt < MAP_MAX_AGE_MS) return mapMeta;
  try {
    const res = await fetch(CSV_URL, { signal: AbortSignal.timeout(90_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const map = parseInstruments(await res.text());
    const count = Object.keys(map).length;
    if (count < 500) throw new Error(`only ${count} NSE stocks in the file`); // a truncated download must not replace a good map
    const fetchedAt = new Date().toISOString();
    idBySymbol = map;
    mapMeta = { count, fetchedAt, error: null };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(MAP_FILE, JSON.stringify({ fetchedAt, map }));
  } catch (err) {
    mapMeta = { ...mapMeta, error: `Could not refresh Sahi instruments: ${err.message}` };
  }
  return mapMeta;
}

function idFor(symbol) {
  if (!idBySymbol) loadCachedMap();
  return (idBySymbol && idBySymbol[String(symbol || '').toUpperCase()]) || null;
}

function startInstrumentRefresh() {
  refreshInstruments().catch(() => {});
  const t = setInterval(() => refreshInstruments().catch(() => {}), 6 * 3600 * 1000);
  if (t.unref) t.unref();
}

// ───────────────────────── API key ─────────────────────────

function readConfig() {
  try {
    const j = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (j && j.keyId && j.secret) return { keyId: String(j.keyId), secret: String(j.secret), savedAt: j.savedAt || null };
  } catch {
    /* not configured */
  }
  return null;
}

function maskKeyId(id) {
  const s = String(id || '');
  return s.length <= 10 ? `${s.slice(0, 3)}…` : `${s.slice(0, 6)}…${s.slice(-4)}`;
}

function cleanCredential(v, label, prefix) {
  const s = String(v ?? '').trim();
  if (!s) throw Object.assign(new Error(`${label} is required.`), { status: 400 });
  if (/\s/.test(s) || s.length > 300) {
    throw Object.assign(new Error(`${label} must be a single line with no spaces.`), { status: 400 });
  }
  if (s.length < 8) {
    throw Object.assign(new Error(`${label} looks too short — copy it again from the Sahi API Dashboard.`), { status: 400 });
  }
  if (prefix && !s.startsWith(prefix)) {
    throw Object.assign(new Error(`${label} should start with "${prefix}" — copy it again from the Sahi API Dashboard.`), { status: 400 });
  }
  return s;
}

function saveConfig({ keyId, secret }) {
  const k = cleanCredential(keyId, 'Key id', 'pk_');
  const sec = cleanCredential(secret, 'Secret', 'sahi_sk_');
  writePrivate(CONFIG_FILE, JSON.stringify({ keyId: k, secret: sec, savedAt: new Date().toISOString() }));
  token = null;
  lastTest = null;
}

function clearConfig() {
  try {
    fs.unlinkSync(CONFIG_FILE);
  } catch {
    /* already gone */
  }
  token = null;
  lastTest = null;
}

/**
 * Mint a Bearer token. It lasts until 06:00 IST and each key may mint 100 a day, so a live token is reused, and one mint at a
 * time is in flight whoever asks (the Settings test, the live data client).
 */
let minting = null;
function mintToken() {
  if (minting) return minting;
  minting = (async () => {
    const cfg = readConfig();
    if (!cfg) return { ok: false, error: 'No Sahi API key saved yet.' };
    if (token && Date.parse(token.expiresAt) - Date.now() > 60_000) {
      lastTest = { ok: true, at: new Date().toISOString() };
      return { ok: true, expiresAt: token.expiresAt, scopes: token.scopes, reused: true };
    }
    try {
      const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key_id: cfg.keyId, secret: cfg.secret }),
        signal: AbortSignal.timeout(20_000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.access_token) {
        let error = body.message || `Sahi answered HTTP ${res.status}`;
        if (res.status === 401) error = 'Sahi did not recognise this key id and secret. Check both and save again.';
        else if (res.status === 429) error = `Sahi is rate-limiting this key (${body.message || 'too many token requests'}). Try again later.`;
        else if (res.status === 403) error = `${error}. A Regular key must be approved in the Sahi API Dashboard each trading day.`;
        lastTest = { ok: false, at: new Date().toISOString(), error };
        return { ok: false, error, code: body.code || null };
      }
      token = { value: body.access_token, expiresAt: body.expires_at, scopes: String(body.scope || '').split(' ').filter(Boolean) };
      lastTest = { ok: true, at: new Date().toISOString() };
      return { ok: true, expiresAt: token.expiresAt, scopes: token.scopes };
    } catch (err) {
      const error = `Could not reach Sahi: ${err.name === 'TimeoutError' ? 'timed out' : err.message}`;
      lastTest = { ok: false, at: new Date().toISOString(), error };
      return { ok: false, error };
    }
  })().finally(() => {
    minting = null;
  });
  return minting;
}

const testConnection = mintToken;

/** The live token for the data client, minted if needed. Throws with Sahi's reason when it cannot. */
async function ensureToken() {
  const r = await mintToken();
  if (!r.ok || !token) throw Object.assign(new Error(r.error || 'Sahi is not connected'), { status: 401 });
  return { value: token.value, expiresAtMs: Date.parse(token.expiresAt) || Date.now() + 3600_000 };
}

function hasLiveToken() {
  return !!(token && Date.parse(token.expiresAt) - Date.now() > 60_000);
}

function tokenValue() {
  return hasLiveToken() ? token.value : null;
}

/** Sahi answered 401: the token is no good (e.g. the key was revoked); the next call mints a new one. */
function invalidateToken() {
  token = null;
}

function isConfigured() {
  return !!readConfig();
}

/** Safe to send to the browser: never includes the secret or the token. */
function status() {
  const cfg = readConfig();
  const live = token && Date.parse(token.expiresAt) > Date.now();
  return {
    configured: !!cfg,
    keyId: cfg ? maskKeyId(cfg.keyId) : null,
    savedAt: cfg ? cfg.savedAt : null,
    connected: !!live,
    expiresAt: live ? token.expiresAt : null,
    scopes: live ? token.scopes : [],
    lastTest,
    instruments: mapMeta,
  };
}

module.exports = {
  splitCsvLine,
  idFor,
  refreshInstruments,
  startInstrumentRefresh,
  parseInstruments,
  saveConfig,
  clearConfig,
  testConnection,
  ensureToken,
  hasLiveToken,
  tokenValue,
  invalidateToken,
  isConfigured,
  status,
};
