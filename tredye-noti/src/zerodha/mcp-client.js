'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AggressorTracker } = require('../engine/aggressor');
const { getMarketStatus } = require('../market/hours');
const { decodeJwtClaims, isJwtExpired, normalizeBearerToken } = require('../upstox/jwt');
const { IST_OFFSET_MS, istDateStr, computeOrderBookStats } = require('../market/quote-utils');
const { McpTransportClient, extractFirstUrl, isAuthErrorText } = require('./mcp-transport');

const DEFAULT_MCP_URL = 'https://mcp.kite.trade/mcp';
const KITE_INSTRUMENTS_NSE_URL = 'https://api.kite.trade/instruments/NSE';
const KITE_INSTRUMENTS_NFO_URL = 'https://api.kite.trade/instruments/NFO';
// Renamed NSE tickers kept in older watchlists/fixtures -> current Kite tradingsymbol
const LEGACY_SYMBOL_ALIASES = {
  TATAMOTORS: 'TMCV',
};

function parseArgsEnv(raw) {
  if (Array.isArray(raw)) return raw.map(String);
  const str = String(raw || '').trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // fall through to whitespace split
    }
  }
  return str.split(/\s+/).filter(Boolean);
}

/**
 * Parses a single RFC-4180 CSV line (handles quoted fields with commas).
 */
function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function parseExpiryMs(expiryStr) {
  const s = String(expiryStr || '').trim();
  if (!s) return 0;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    // Expiry stays active until 15:30 IST (10:00 UTC) on expiry date
    return Date.parse(`${s}T10:00:00Z`) || 0;
  }
  const n = Number(s);
  if (Number.isFinite(n) && n > 0) return n;
  return Date.parse(s) || 0;
}

function mapKiteInterval(unit = 'minutes', interval = 3) {
  const u = String(unit || 'minutes').toLowerCase();
  const n = Number(interval || 1);
  if (u === 'days' || u === 'day' || u === '1d') return 'day';
  if (u === 'hours' || u === 'hour') return n === 1 ? '60minute' : `${n * 60}minute`;
  if (n === 1) return 'minute';
  if (n === 60) return '60minute';
  return `${n}minute`;
}

function formatIstDateTime(ms) {
  const d = new Date(ms + IST_OFFSET_MS);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

/**
 * Zerodha Kite MCP connector implementing the same market-data contract as UpstoxClient.
 * Talks to Zerodha's Kite MCP server (`https://mcp.kite.trade/mcp`, SSE, or stdio binary)
 * over JSON-RPC 2.0 (`tools/list`, `tools/call`) for login, instrument lookup, quotes/depth,
 * historical candles, and a live quote polling stream.
 */
class ZerodhaMcpClient {
  constructor(options = {}) {
    this.provider = 'zerodha_mcp';
    this.mcpUrl = (
      options.mcpUrl !== undefined
        ? options.mcpUrl
        : process.env.ZERODHA_MCP_URL || DEFAULT_MCP_URL
    ).trim();
    this.mcpTransport = (
      options.mcpTransport !== undefined
        ? options.mcpTransport
        : process.env.ZERODHA_MCP_TRANSPORT || 'auto'
    ).trim().toLowerCase();
    this.mcpCommand = (
      options.mcpCommand !== undefined
        ? options.mcpCommand
        : process.env.ZERODHA_MCP_COMMAND || ''
    ).trim();
    this.mcpArgs =
      options.mcpArgs !== undefined
        ? parseArgsEnv(options.mcpArgs)
        : parseArgsEnv(process.env.ZERODHA_MCP_ARGS);

    this.apiKey = (
      options.apiKey !== undefined
        ? options.apiKey
        : process.env.ZERODHA_API_KEY || process.env.KITE_API_KEY || ''
    ).trim();
    this.apiSecret = (
      options.apiSecret !== undefined
        ? options.apiSecret
        : process.env.ZERODHA_API_SECRET || process.env.KITE_API_SECRET || ''
    ).trim();
    this.accessToken = normalizeBearerToken(
      options.accessToken !== undefined
        ? options.accessToken
        : process.env.ZERODHA_ACCESS_TOKEN || process.env.ZERODHA_MCP_TOKEN || ''
    );
    this.redirectUri = (
      options.redirectUri !== undefined
        ? options.redirectUri
        : process.env.ZERODHA_REDIRECT_URI || `http://localhost:${process.env.PORT || 4600}/api/zerodha/callback`
    ).trim();
    this.oauthClientId = (options.oauthClientId || '').trim();
    this.refreshToken = (options.refreshToken || '').trim();
    this.tokenExpiresAt = 0;
    this._pendingOAuth = new Map();
    this.sessionId = (
      options.sessionId !== undefined
        ? options.sessionId
        : process.env.ZERODHA_MCP_SESSION_ID || ''
    ).trim();
    this.sessionAuthenticated = Boolean(options.sessionAuthenticated || this.accessToken);
    this.tokenSource = options.tokenSource || (this.accessToken ? 'token' : '');
    this.authFailed = false;
    this.userProfile = null;
    this.loginUrl = '';
    this.issuedAt = 0;

    this.pollIntervalMs = Math.max(3000, Number(options.pollIntervalMs || process.env.ZERODHA_MCP_POLL_MS || 5000));
    this.useMcpInstrumentsOnly = Boolean(
      options.useMcpInstrumentsOnly !== undefined
        ? options.useMcpInstrumentsOnly
        : String(process.env.ZERODHA_MCP_INSTRUMENTS_ONLY || '').toLowerCase() === 'true'
    );
    this.tokenFile = options.tokenFile || path.join(process.cwd(), 'data', 'zerodha-mcp-token.json');
    this.instrumentsFile =
      options.instrumentsFile || path.join(process.cwd(), 'data', 'zerodha-instruments-map.json');

    this.instrumentBySymbol = new Map();
    this.symbolByInstrumentKey = new Map();
    this.instrumentsLoadedAt = 0;
    this.futuresBySymbol = new Map();
    this.futureSymByKey = new Map();
    this.futureTicks = new Map();
    this._mcpSearchAttempted = new Set();

    this.wsConnected = false;
    this.wsWantedKeys = [];
    this.wsWantedSymbols = [];
    this.onTickCallback = null;
    this._streamTimer = null;
    this._streamActive = false;
    this._streamInFlight = false;

    this.aggressor = new AggressorTracker({ minSamples: 20 });
    this.lastTickAt = 0;
    this.lastError = null;
    this.marketStatus = null;
    this.rateLimitedUntil = 0;
    this.candleCache = new Map();
    this.candleInFlight = new Map();

    this.transport =
      options.transport ||
      new McpTransportClient({
        url: this.mcpUrl,
        transport: this.mcpTransport,
        command: this.mcpCommand,
        args: this.mcpArgs,
        accessToken: this.accessToken,
        sessionId: this.sessionId,
        env: {
          ...(this.apiKey ? { KITE_API_KEY: this.apiKey } : {}),
          ...(this.apiSecret ? { KITE_API_SECRET: this.apiSecret } : {}),
        },
      });

    this.loadSavedToken();
    this.loadCachedInstruments();
  }

  _syncTransport() {
    if (!this.transport) return;
    if ('url' in this.transport) this.transport.url = this.mcpUrl;
    if ('transport' in this.transport) this.transport.transport = this.mcpTransport;
    if ('command' in this.transport) this.transport.command = this.mcpCommand;
    if ('args' in this.transport) this.transport.args = this.mcpArgs;
    if (typeof this.transport.setAccessToken === 'function') {
      this.transport.setAccessToken(this.accessToken);
    }
    if (typeof this.transport.setSessionId === 'function' && this.sessionId) {
      this.transport.setSessionId(this.sessionId);
    }
  }

  loadSavedToken() {
    try {
      if (!fs.existsSync(this.tokenFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.tokenFile, 'utf8'));
      const rawAccess = normalizeBearerToken(raw?.accessToken || '');
      if (rawAccess && !this.accessToken) this.accessToken = rawAccess;
      if (raw?.sessionId && !this.sessionId) this.sessionId = String(raw.sessionId);
      if (raw?.oauthClientId && !this.oauthClientId) this.oauthClientId = String(raw.oauthClientId);
      if (raw?.refreshToken && !this.refreshToken) this.refreshToken = String(raw.refreshToken);
      if (raw?.tokenExpiresAt) this.tokenExpiresAt = Number(raw.tokenExpiresAt);
      if (raw?.sessionAuthenticated && !this.authFailed) {
        this.sessionAuthenticated = true;
      }
      if (raw?.tokenSource && !this.tokenSource) this.tokenSource = String(raw.tokenSource);
      if (raw?.userProfile) this.userProfile = raw.userProfile;
      if (raw?.issuedAt) this.issuedAt = Number(raw.issuedAt);
      this._syncTransport();
    } catch {
      // ignore corrupted token cache
    }
  }

  saveToken() {
    try {
      fs.mkdirSync(path.dirname(this.tokenFile), { recursive: true });
      fs.writeFileSync(
        this.tokenFile,
        JSON.stringify(
          {
            accessToken: this.accessToken || undefined,
            sessionId: this.transport?.sessionId || this.sessionId || undefined,
            oauthClientId: this.oauthClientId || undefined,
            refreshToken: this.refreshToken || undefined,
            tokenExpiresAt: this.tokenExpiresAt || undefined,
            sessionAuthenticated: Boolean(this.sessionAuthenticated),
            tokenSource: this.tokenSource || undefined,
            userProfile: this.userProfile || undefined,
            issuedAt: this.issuedAt || undefined,
          },
          null,
          2
        ),
        { mode: 0o600 }
      );
    } catch {
      // ignore write failures
    }
  }

  clearToken() {
    this.accessToken = '';
    this.refreshToken = '';
    this.sessionId = '';
    this.tokenExpiresAt = 0;
    this.sessionAuthenticated = false;
    this.tokenSource = '';
    this.authFailed = false;
    this.userProfile = null;
    this.loginUrl = '';
    this.issuedAt = 0;
    this.lastError = null;
    this.stopWebSocket();
    if (typeof this.transport?.resetSession === 'function') {
      this.transport.resetSession();
    }
    try {
      if (fs.existsSync(this.tokenFile)) fs.unlinkSync(this.tokenFile);
    } catch {
      // ignore
    }
  }

  updateConfig({
    mcpUrl,
    mcpTransport,
    apiKey,
    apiSecret,
    accessToken,
    sessionId,
    sessionAuthenticated,
    pollIntervalMs,
    tokenSource,
  } = {}) {
    let transportChanged = false;
    if (mcpUrl !== undefined && String(mcpUrl).trim()) {
      const next = String(mcpUrl).trim();
      if (next !== this.mcpUrl) transportChanged = true;
      this.mcpUrl = next;
    }
    if (mcpTransport !== undefined && String(mcpTransport).trim()) {
      const next = String(mcpTransport).trim().toLowerCase();
      if (['auto', 'http', 'sse'].includes(next) && next !== this.mcpTransport) {
        transportChanged = true;
        this.mcpTransport = next;
      }
    }
    if (apiKey !== undefined) this.apiKey = String(apiKey).trim();
    if (apiSecret !== undefined && apiSecret !== '') this.apiSecret = String(apiSecret).trim();
    if (pollIntervalMs !== undefined && Number(pollIntervalMs) >= 3000) {
      this.pollIntervalMs = Number(pollIntervalMs);
    }

    let tokenChanged = false;
    const cleanToken = accessToken !== undefined ? normalizeBearerToken(accessToken) : '';
    if (cleanToken) {
      this.accessToken = cleanToken;
      this.sessionAuthenticated = true;
      this.authFailed = false;
      this.issuedAt = Date.now();
      this.tokenSource = tokenSource || 'mcp_token';
      tokenChanged = true;
    }
    if (sessionId !== undefined && String(sessionId).trim()) {
      this.sessionId = String(sessionId).trim();
      tokenChanged = true;
    }
    if (sessionAuthenticated !== undefined) {
      this.sessionAuthenticated = Boolean(sessionAuthenticated);
      if (this.sessionAuthenticated) {
        this.authFailed = false;
        this.issuedAt = this.issuedAt || Date.now();
        this.tokenSource = tokenSource || this.tokenSource || 'mcp_oauth';
      }
      tokenChanged = true;
    }

    this._syncTransport();
    if (transportChanged && typeof this.transport?.resetSession === 'function') {
      this.transport.resetSession();
    }
    if (tokenChanged) this.saveToken();
    this.lastError = null;
  }

  isConfigured() {
    return Boolean(this.mcpCommand || this.mcpUrl);
  }

  getTokenInfo() {
    const token = normalizeBearerToken(this.accessToken);
    const hasSession = Boolean(token || this.sessionAuthenticated);
    if (!hasSession) {
      return {
        hasToken: false,
        expired: false,
        authFailed: Boolean(this.authFailed),
        tokenType: 'none',
        expiresAt: null,
        expiresInHours: null,
        expiresInDays: null,
      };
    }

    const claims = token ? decodeJwtClaims(token) : null;
    const expMs = claims?.expMs || (this.tokenExpiresAt > 0 ? this.tokenExpiresAt : null);
    const expired = expMs !== null ? (claims?.expMs ? isJwtExpired(token) : Date.now() >= expMs) : false;
    const remainingMs = expMs !== null ? Math.max(0, expMs - Date.now()) : null;

    return {
      hasToken: true,
      expired,
      authFailed: Boolean(this.authFailed),
      tokenType: this.tokenSource || (token ? 'mcp_token' : 'mcp_oauth'),
      expiresAt: expMs,
      expiresInHours: remainingMs !== null ? Number((remainingMs / 3600000).toFixed(1)) : null,
      expiresInDays: remainingMs !== null ? Math.floor(remainingMs / 86400000) : null,
    };
  }

  isTokenExpired() {
    return this.getTokenInfo().expired;
  }

  isConnected() {
    const info = this.getTokenInfo();
    return info.hasToken && !info.expired && !info.authFailed;
  }

  getStatus() {
    const info = this.getTokenInfo();
    return {
      provider: this.provider,
      configured: this.isConfigured(),
      mcpUrl: this.mcpUrl,
      mcpTransport: this.transport?.effectiveTransport || this.mcpTransport,
      mcpCommand: this.mcpCommand || '',
      hasApiKey: Boolean(this.apiKey),
      hasApiSecret: Boolean(this.apiSecret),
      apiKeyPreview: this.apiKey ? `${this.apiKey.slice(0, 6)}…${this.apiKey.slice(-4)}` : '',
      connected: this.isConnected(),
      hasToken: info.hasToken,
      tokenType: info.tokenType,
      tokenExpired: info.expired,
      authFailed: info.authFailed,
      expiresAt: info.expiresAt,
      expiresInHours: info.expiresInHours,
      expiresInDays: info.expiresInDays,
      sessionId: this.transport?.sessionId || this.sessionId || '',
      loginUrl: this.loginUrl || '',
      feedMode: 'mcp_poll',
      pollIntervalMs: this.pollIntervalMs,
      tools: typeof this.transport?.getToolNames === 'function' ? this.transport.getToolNames() : [],
      user: this.userProfile
        ? {
            userId: this.userProfile.user_id || this.userProfile.userId || '',
            userName: this.userProfile.user_name || this.userProfile.userName || '',
            email: this.userProfile.email || '',
          }
        : null,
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

  getAuthUrl() {
    if (this.loginUrl) return this.loginUrl;
    if (this.apiKey) {
      return `https://kite.trade/connect/login?api_key=${encodeURIComponent(this.apiKey)}&v=3`;
    }
    throw new Error('Call Zerodha MCP login first to obtain a Kite authorization URL.');
  }

  async discoverOAuthMetadata(resourceMetadataUrl = '') {
    const mcpBase = new URL(this.mcpUrl);
    const prUrl = resourceMetadataUrl || `${mcpBase.origin}/.well-known/oauth-protected-resource`;

    let resource = this.mcpUrl;
    let authServerOrigin = mcpBase.origin;
    let scopes = ['default'];

    try {
      const prRes = await fetch(prUrl, { headers: { Accept: 'application/json' } });
      if (prRes.ok) {
        const pr = await prRes.json();
        if (pr?.resource) resource = String(pr.resource);
        if (Array.isArray(pr?.authorization_servers) && pr.authorization_servers[0]) {
          authServerOrigin = String(pr.authorization_servers[0]).replace(/\/+$/, '');
        }
        if (Array.isArray(pr?.scopes_supported) && pr.scopes_supported.length) {
          scopes = pr.scopes_supported.map(String);
        }
      }
    } catch {
      // fall back to authServerOrigin defaults
    }

    const asRes = await fetch(`${authServerOrigin}/.well-known/oauth-authorization-server`, {
      headers: { Accept: 'application/json' },
    });
    if (!asRes.ok) {
      throw new Error(`Failed to load Zerodha MCP OAuth metadata (HTTP ${asRes.status})`);
    }
    const asMeta = await asRes.json();
    if (!asMeta?.authorization_endpoint || !asMeta?.token_endpoint) {
      throw new Error('Zerodha MCP OAuth metadata is missing authorization_endpoint or token_endpoint');
    }
    return {
      resource,
      scopes,
      issuer: asMeta.issuer || authServerOrigin,
      authorizationEndpoint: asMeta.authorization_endpoint,
      tokenEndpoint: asMeta.token_endpoint,
      registrationEndpoint: asMeta.registration_endpoint || '',
      codeChallengeMethods: asMeta.code_challenge_methods_supported || ['S256'],
    };
  }

  async registerOAuthClient(meta, redirectUri) {
    if (this.oauthClientId && this._registeredRedirectUri === redirectUri) {
      return this.oauthClientId;
    }
    if (!meta.registrationEndpoint) {
      throw new Error('Zerodha MCP server does not advertise a dynamic client registration endpoint');
    }

    const res = await fetch(meta.registrationEndpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_name: 'Tredye Flow Alerts',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json?.client_id) {
      throw new Error(
        json?.error_description || json?.error || `Zerodha MCP client registration failed (HTTP ${res.status})`
      );
    }
    this.oauthClientId = String(json.client_id);
    this._registeredRedirectUri = redirectUri;
    this.saveToken();
    return this.oauthClientId;
  }

  async startOAuthFlow({ redirectUri = this.redirectUri, resourceMetadataUrl = '' } = {}) {
    const meta = await this.discoverOAuthMetadata(resourceMetadataUrl);
    const clientId = await this.registerOAuthClient(meta, redirectUri);

    const state = crypto.randomBytes(16).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    this._pendingOAuth.set(state, {
      state,
      codeVerifier,
      redirectUri,
      clientId,
      tokenEndpoint: meta.tokenEndpoint,
      resource: meta.resource,
      createdAt: Date.now(),
    });
    // Prune stale pending flows older than 15 minutes
    for (const [k, v] of this._pendingOAuth) {
      if (Date.now() - v.createdAt > 15 * 60 * 1000) this._pendingOAuth.delete(k);
    }

    const url = new URL(meta.authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', state);
    if (meta.scopes?.length) url.searchParams.set('scope', meta.scopes.join(' '));
    if (meta.resource) url.searchParams.set('resource', meta.resource);

    this.loginUrl = url.toString();
    return { authMode: 'oauth2', loginUrl: this.loginUrl, state };
  }

  async exchangeOAuthCode(code, state) {
    if (!code) throw new Error('Authorization code is required');
    const pending = state ? this._pendingOAuth.get(String(state)) : null;
    if (!pending) {
      throw new Error('OAuth state expired or unknown — please click "Login via Kite MCP" again.');
    }
    this._pendingOAuth.delete(String(state));

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(code).trim(),
      redirect_uri: pending.redirectUri,
      client_id: pending.clientId,
      code_verifier: pending.codeVerifier,
    });
    if (pending.resource) body.set('resource', pending.resource);

    const res = await fetch(pending.tokenEndpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json?.access_token) {
      const msg =
        json?.error_description || json?.error || `Zerodha MCP OAuth token exchange failed (HTTP ${res.status})`;
      this.lastError = msg;
      throw new Error(msg);
    }

    this.accessToken = normalizeBearerToken(json.access_token);
    if (json.refresh_token) this.refreshToken = String(json.refresh_token);
    this.tokenExpiresAt = json.expires_in ? Date.now() + Number(json.expires_in) * 1000 : 0;
    this.sessionAuthenticated = true;
    this.authFailed = false;
    this.loginUrl = '';
    this.issuedAt = Date.now();
    this.tokenSource = 'mcp_oauth2';
    this.lastError = null;
    this.transport.setAccessToken(this.accessToken);

    try {
      await this.transport.ensureInitialized(true);
    } catch (err) {
      if ((err.status === 401 || err.status === 403 || err.resourceMetadataUrl) && !err.loginUrl) {
        try {
          const flow = await this.startOAuthFlow({
            redirectUri: this.redirectUri,
            resourceMetadataUrl: err.resourceMetadataUrl || '',
          });
          err.loginUrl = flow.loginUrl;
        } catch {
          // keep original 401 error
        }
      }
      throw err;
    }
    const tools = this.transport.getToolNames();
    await this.refreshProfile();
    this.sessionId = this.transport.sessionId || this.sessionId;
    this.saveToken();
    return this.userProfile || { authenticated: true, tools };
  }

  async refreshProfile() {
    await this.transport.ensureInitialized();
    const tools = this.transport.getToolNames();
    try {
      let prof = null;
      if (tools.includes('portfolio')) {
        prof = await this._callTool(['portfolio'], { mode: 'profile' });
      } else if (tools.includes('get_profile')) {
        prof = await this._callTool(['get_profile'], {});
      }
      if (prof && typeof prof === 'object') {
        this.userProfile = prof.data && !prof.user_id ? prof.data : prof;
        this.saveToken();
      }
    } catch {
      // profile fetch is optional
    }
    return this.userProfile;
  }

  async initiateLogin(redirectUri = this.redirectUri) {
    if (!this.isConfigured()) {
      throw new Error('Zerodha MCP URL or command must be configured first');
    }
    try {
      await this.transport.ensureInitialized();
      const res = await this.transport.callTool(['login', 'kite_login'], {});
      const rawText = typeof res === 'string' ? res : JSON.stringify(res || {});
      const url = extractFirstUrl(rawText) || res?.login_url || res?.url || '';
      if (url) {
        this.loginUrl = url;
        this.sessionId = this.transport.sessionId || this.sessionId;
        return { authMode: 'mcp_tool', loginUrl: url };
      }
      // If login returned profile/already authenticated without URL
      if (res && (res.user_id || res.authenticated || /already\s+logged\s+in/i.test(rawText))) {
        this.sessionAuthenticated = true;
        this.authFailed = false;
        this.issuedAt = Date.now();
        this.tokenSource = 'mcp_oauth';
        if (res.user_id) this.userProfile = res;
        this.saveToken();
        return { authMode: 'mcp_tool', loginUrl: null };
      }
    } catch (err) {
      if (err.status === 401 || err.status === 403 || err.resourceMetadataUrl) {
        return this.startOAuthFlow({
          redirectUri,
          resourceMetadataUrl: err.resourceMetadataUrl || '',
        });
      }
      if (err.loginUrl) {
        this.loginUrl = err.loginUrl;
        return { authMode: 'mcp_tool', loginUrl: err.loginUrl };
      }
      if (!this.apiKey) throw err;
    }
    const fallbackUrl = this.getAuthUrl();
    this.loginUrl = fallbackUrl;
    return { authMode: 'mcp_tool', loginUrl: fallbackUrl };
  }

  async _callTool(candidates, argsOrBuilder) {
    if (this.rateLimitedUntil && Date.now() < this.rateLimitedUntil) {
      const err = new Error(
        `Zerodha MCP rate limit: backing off until ${new Date(this.rateLimitedUntil).toISOString()}`
      );
      err.status = 429;
      err.backoff = true;
      throw err;
    }
    try {
      const result = await this.transport.callTool(candidates, argsOrBuilder);
      if (this.transport?.sessionId) {
        this.sessionId = this.transport.sessionId;
      }
      this.authFailed = false;
      this.lastError = null;
      return result;
    } catch (err) {
      if (err.status === 429) {
        const retrySec = Number(err.retryAfterSec);
        this.rateLimitedUntil = Date.now() + (retrySec > 0 ? retrySec * 1000 : 60000);
      }
      if (err.status === 401 || err.status === 403 || isAuthErrorText(err.message)) {
        err.status = err.status || 401;
        this.authFailed = true;
        this.wsConnected = false;
        if (err.loginUrl) this.loginUrl = err.loginUrl;
      }
      this.lastError = err.message;
      throw err;
    }
  }

  /**
   * Verifies connectivity & authentication against the Zerodha MCP server.
   * Accepts an optional bearer/session token or tests the active MCP session directly.
   */
  async verifyAccessToken(rawToken = '') {
    const clean = normalizeBearerToken(rawToken);
    if (clean) {
      const claims = decodeJwtClaims(clean);
      if (claims?.expMs && Date.now() >= claims.expMs) {
        const err = new Error(
          `This Zerodha MCP token expired on ${new Date(claims.expMs).toLocaleString('en-IN', {
            timeZone: 'Asia/Kolkata',
          })} IST.`
        );
        err.status = 400;
        throw err;
      }
      this.transport.setAccessToken(clean);
    }

    try {
      await this.transport.ensureInitialized(true);
    } catch (err) {
      if ((err.status === 401 || err.status === 403 || err.resourceMetadataUrl) && !err.loginUrl) {
        try {
          const flow = await this.startOAuthFlow({
            redirectUri: this.redirectUri,
            resourceMetadataUrl: err.resourceMetadataUrl || '',
          });
          err.loginUrl = flow.loginUrl;
        } catch {
          // keep original 401 error
        }
      }
      throw err;
    }
    const tools = this.transport.getToolNames();
    let user = null;

    if (tools.includes('portfolio')) {
      const prof = await this._callTool(['portfolio'], { mode: 'profile' });
      if (prof && typeof prof === 'object') user = prof.data && !prof.user_id ? prof.data : prof;
    } else if (tools.includes('get_profile')) {
      const prof = await this._callTool(['get_profile'], {});
      if (prof && typeof prof === 'object') {
        user = prof.data || prof;
      }
    } else if (tools.includes('market')) {
      await this._callTool(['market'], { mode: 'quote', instruments: ['NSE:RELIANCE'] });
    } else if (tools.includes('get_quotes') || tools.includes('get_quote')) {
      await this._callTool(['get_quotes', 'get_quote'], def =>
        this._buildQuotesArgs(def, ['NSE:RELIANCE'])
      );
    }

    this.sessionAuthenticated = true;
    this.authFailed = false;
    this.loginUrl = '';
    this.sessionId = this.transport.sessionId || this.sessionId;
    if (clean) {
      this.accessToken = clean;
      this.tokenSource = 'mcp_token';
    } else {
      this.tokenSource = this.tokenSource || 'mcp_oauth';
    }
    this.issuedAt = Date.now();
    if (user) this.userProfile = user;
    this.saveToken();
    return { ok: true, token: clean, tools, user };
  }

  _buildQuotesArgs(toolDef, keys) {
    const props = toolDef?.inputSchema?.properties || {};
    if ('instruments' in props) return { instruments: keys };
    if ('symbols' in props) return { symbols: keys };
    if ('instrument_keys' in props) return { instrument_keys: keys };
    return { instruments: keys };
  }

  _buildSearchArgs(toolDef, query, exchange) {
    const props = toolDef?.inputSchema?.properties || {};
    const args = { query };
    if (exchange && 'exchange' in props) args.exchange = exchange;
    if ('limit' in props) args.limit = 20;
    return args;
  }

  _buildHistoricalArgs(toolDef, { token, key, from, to, interval, oi = true }) {
    const props = toolDef?.inputSchema?.properties || {};
    const args = { interval };
    if ('instrument_token' in props || !('instrument' in props)) {
      args.instrument_token = token;
    } else {
      args.instrument = key;
    }
    if ('from_date' in props || !('from' in props)) args.from_date = from;
    else args.from = from;
    if ('to_date' in props || !('to' in props)) args.to_date = to;
    else args.to = to;
    if ('oi' in props || oi) args.oi = Boolean(oi);
    if ('continuous' in props) args.continuous = false;
    return args;
  }

  loadCachedInstruments() {
    try {
      if (!fs.existsSync(this.instrumentsFile)) return false;
      const raw = JSON.parse(fs.readFileSync(this.instrumentsFile, 'utf8'));
      if (!raw || !Array.isArray(raw.entries)) return false;
      this.instrumentBySymbol.clear();
      this.symbolByInstrumentKey.clear();
      for (const item of raw.entries) {
        this.instrumentBySymbol.set(item.sym, item);
        this.symbolByInstrumentKey.set(item.key, item.sym);
        if (item.instrumentToken) {
          this.symbolByInstrumentKey.set(String(item.instrumentToken), item.sym);
        }
      }
      this.futuresBySymbol = new Map(Object.entries(raw.futures || {}));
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
        JSON.stringify({
          version: 1,
          loadedAt: this.instrumentsLoadedAt,
          entries: [...this.instrumentBySymbol.values()],
          futures: Object.fromEntries(this.futuresBySymbol.entries()),
        })
      );
    } catch {
      // ignore cache write failure
    }
  }

  _ingestInstrumentRecords(records = []) {
    for (const r of records) {
      if (!r) continue;
      const exch = String(r.exchange || '').toUpperCase().trim();
      const seg = String(r.segment || '').toUpperCase().trim();
      const type = String(r.instrument_type || '').toUpperCase().trim();
      const ts = String(r.tradingsymbol || r.trading_symbol || '').toUpperCase().trim();
      const token = Number(r.instrument_token || 0);
      if (!ts || !token) continue;

      if ((exch === 'NFO' || seg === 'NFO-FUT') && type === 'FUT') {
        const underlying = String(r.name || ts.replace(/\d{2}[A-Z]{3}FUT$/, ''))
          .toUpperCase()
          .trim();
        if (!underlying) continue;
        const futKey = `NFO:${ts}`;
        const list = this.futuresBySymbol.get(underlying) || [];
        if (!list.some(x => x.key === futKey)) {
          list.push({
            key: futKey,
            tradingSymbol: ts,
            instrumentToken: token,
            expiry: parseExpiryMs(r.expiry),
            lot: Number(r.lot_size || 1),
          });
          list.sort((a, b) => a.expiry - b.expiry);
          this.futuresBySymbol.set(underlying, list);
        }
        continue;
      }

      if ((exch === 'NSE' || seg === 'NSE') && (!type || type === 'EQ')) {
        const key = `NSE:${ts}`;
        if (!this.instrumentBySymbol.has(ts)) {
          const entry = {
            sym: ts,
            key,
            instrumentToken: token,
            exchangeToken: r.exchange_token ? String(r.exchange_token).trim() : '',
            name: r.name || ts,
            isin: r.isin || '',
            lotSize: Number(r.lot_size || 1),
          };
          this.instrumentBySymbol.set(ts, entry);
          this.symbolByInstrumentKey.set(key, ts);
          this.symbolByInstrumentKey.set(String(token), ts);
        }
      }
    }
  }

  _parseKiteInstrumentsCsv(csvText) {
    const lines = String(csvText || '').split(/\r?\n/);
    if (lines.length < 2) return [];
    const header = parseCsvLine(lines[0]).map(h => h.trim());
    const idx = {};
    header.forEach((h, i) => {
      idx[h] = i;
    });
    const records = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      const cols = parseCsvLine(line);
      records.push({
        instrument_token: cols[idx.instrument_token],
        exchange_token: cols[idx.exchange_token],
        tradingsymbol: cols[idx.tradingsymbol],
        name: cols[idx.name],
        expiry: cols[idx.expiry],
        lot_size: cols[idx.lot_size],
        instrument_type: cols[idx.instrument_type],
        segment: cols[idx.segment],
        exchange: cols[idx.exchange],
      });
    }
    return records;
  }

  async _fetchInstrumentCsv(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return this._parseKiteInstrumentsCsv(await res.text());
  }

  async _resolveSymbolViaMcp(symbol) {
    const sym = String(symbol || '').toUpperCase().trim();
    if (!sym || this._mcpSearchAttempted.has(sym) || !this.isConnected()) return null;
    this._mcpSearchAttempted.add(sym);

    try {
      await this.transport.ensureInitialized();
      const useGrouped = this.transport.getToolNames().includes('market');
      if (useGrouped) {
        const nseRes = await this._callTool(['market'], {
          mode: 'search',
          query: sym,
          filter_on: 'tradingsymbol',
          limit: 50,
        });
        const list = Array.isArray(nseRes) ? nseRes : nseRes?.data || [];
        if (Array.isArray(list)) this._ingestInstrumentRecords(list);

        const nfoRes = await this._callTool(['market'], {
          mode: 'search',
          query: `NFO:${sym}`,
          filter_on: 'underlying',
          limit: 50,
        });
        const futList = Array.isArray(nfoRes) ? nfoRes : nfoRes?.data || [];
        if (Array.isArray(futList)) this._ingestInstrumentRecords(futList);
      } else {
        const nseRes = await this._callTool(['search_instruments', 'get_instruments'], def =>
          this._buildSearchArgs(def, sym, 'NSE')
        );
        const list = Array.isArray(nseRes) ? nseRes : nseRes?.data || nseRes?.instruments || [];
        if (Array.isArray(list)) this._ingestInstrumentRecords(list);

        const nfoRes = await this._callTool(['search_instruments', 'get_instruments'], def =>
          this._buildSearchArgs(def, sym, 'NFO')
        );
        const futList = Array.isArray(nfoRes) ? nfoRes : nfoRes?.data || nfoRes?.instruments || [];
        if (Array.isArray(futList)) this._ingestInstrumentRecords(futList);
      }

      this.instrumentsLoadedAt = Date.now();
      this._saveInstrumentsCache();
    } catch {
      // ignore single-symbol lookup failures
    }
    return this.instrumentBySymbol.get(sym) || null;
  }

  async ensureInstruments(force = false) {
    const ttlMs = 18 * 3600 * 1000;
    if (!force && this.instrumentBySymbol.size > 100 && Date.now() - this.instrumentsLoadedAt < ttlMs) {
      return;
    }
    if (this.useMcpInstrumentsOnly) return;

    try {
      const [nseRecords, nfoRecords] = await Promise.all([
        this._fetchInstrumentCsv(KITE_INSTRUMENTS_NSE_URL),
        this._fetchInstrumentCsv(KITE_INSTRUMENTS_NFO_URL).catch(() => []),
      ]);
      if (nseRecords.length > 0) {
        this.instrumentBySymbol.clear();
        this.symbolByInstrumentKey.clear();
        this.futuresBySymbol.clear();
        this._ingestInstrumentRecords(nseRecords);
        this._ingestInstrumentRecords(nfoRecords);
        this.instrumentsLoadedAt = Date.now();
        this._saveInstrumentsCache();
      }
    } catch {
      // Fall back to on-demand MCP `search_instruments` per symbol
    }
  }

  _resolveEffectiveSymbol(symbol) {
    const sym = String(symbol || '').toUpperCase().trim();
    if (!sym) return '';
    if (this.instrumentBySymbol.has(sym)) return sym;
    const alias = LEGACY_SYMBOL_ALIASES[sym];
    if (alias && this.instrumentBySymbol.has(alias)) return alias;
    return sym;
  }

  getInstrumentKey(symbol) {
    const sym = this._resolveEffectiveSymbol(symbol);
    if (!sym) return null;
    return this.instrumentBySymbol.get(sym)?.key || `NSE:${sym}`;
  }

  getInstrumentToken(symbolOrKey) {
    const raw = String(symbolOrKey || '').trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) return Number(raw);
    const upper = raw.toUpperCase();
    const rawSym = upper.includes(':') ? upper.split(':')[1] : upper;
    const sym = this._resolveEffectiveSymbol(rawSym);
    const eq = this.instrumentBySymbol.get(sym);
    if (eq?.instrumentToken && (!upper.startsWith('NFO:'))) return eq.instrumentToken;
    for (const fList of this.futuresBySymbol.values()) {
      for (const f of fList) {
        if (f.key === upper || f.tradingSymbol === upper) return f.instrumentToken;
      }
    }
    return eq?.instrumentToken || null;
  }

  activeFutures(symbol, nowMs = Date.now()) {
    const eff = this._resolveEffectiveSymbol(symbol);
    const list = this.futuresBySymbol.get(eff) || [];
    return list.filter(f => f.expiry > nowMs).slice(0, 2);
  }

  liveFuturesOi(symbol, nowMs = Date.now()) {
    const contracts = this.activeFutures(symbol, nowMs);
    if (!contracts.length) return null;
    let oi = 0;
    let seen = 0;
    let ts = 0;
    for (const f of contracts) {
      const t = this.futureTicks.get(f.key);
      if (!t || !(t.oi >= 0)) continue;
      oi += t.oi;
      seen++;
      ts = Math.max(ts, t.ts || 0);
    }
    if (seen !== contracts.length) return null;
    const near = this.futureTicks.get(contracts[0].key);
    return { oi, ts, contracts, nearLtp: near?.ltp || null, nearPrev: near?.cp || null };
  }

  normalizeRawCandles(raw) {
    if (!Array.isArray(raw) || raw.length === 0) return null;
    return raw
      .map(c => {
        if (Array.isArray(c)) {
          return {
            ts: Date.parse(c[0]) || 0,
            iso: String(c[0] || ''),
            o: Number(c[1]),
            h: Number(c[2]),
            l: Number(c[3]),
            c: Number(c[4]),
            v: Number(c[5] || 0),
            oi: Number(c[6] || 0),
          };
        }
        const dateVal = c.date || c.timestamp || c.ts || '';
        return {
          ts: typeof dateVal === 'number' ? dateVal : Date.parse(dateVal) || 0,
          iso: String(dateVal),
          o: Number(c.open ?? c.o),
          h: Number(c.high ?? c.h),
          l: Number(c.low ?? c.l),
          c: Number(c.close ?? c.c),
          v: Number(c.volume ?? c.v ?? 0),
          oi: Number(c.oi ?? 0),
        };
      })
      .filter(b => b.ts > 0 && Number.isFinite(b.o) && Number.isFinite(b.c) && b.o > 0 && b.c > 0)
      .sort((a, b) => a.ts - b.ts);
  }

  async _fetchCandlesByTokenOrKey(key, token, interval, fromStr, toStr) {
    await this.transport.ensureInitialized();
    const useGrouped = this.transport.getToolNames().includes('market');
    const numericToken = Number(token);
    const res = useGrouped
      ? await this._callTool(['market'], {
          mode: 'historical',
          instrument_token: Number.isFinite(numericToken) && numericToken > 0 ? numericToken : token,
          interval,
          from_date: fromStr,
          to_date: toStr,
          oi: true,
          continuous: false,
        })
      : await this._callTool(['get_historical_data', 'historical_data'], def =>
          this._buildHistoricalArgs(def, {
            token: token || key,
            key,
            from: fromStr,
            to: toStr,
            interval,
            oi: true,
          })
        );
    const raw = Array.isArray(res) ? res : res?.candles || res?.data?.candles || res?.data || [];
    return this.normalizeRawCandles(raw);
  }

  async fetchDailyCandlesByKey(key, from, to) {
    if (!this.isConnected()) return null;
    await this.ensureInstruments();
    let token = this.getInstrumentToken(key);
    if (!token && String(key).includes(':')) {
      const sym = String(key).split(':')[1];
      await this._resolveSymbolViaMcp(sym);
      token = this.getInstrumentToken(key);
    }
    if (!token) return null;
    return this._fetchCandlesByTokenOrKey(key, token, 'day', `${from} 00:00:00`, `${to} 23:59:59`);
  }

  async _fetchQuotesMap(keys = []) {
    if (!keys.length) return {};
    await this.transport.ensureInitialized();
    const useGrouped = this.transport.getToolNames().includes('market');
    const merged = {};
    const chunkSize = 400;
    for (let i = 0; i < keys.length; i += chunkSize) {
      if (i > 0) {
        // Kite Quote API limit is 1 req/sec; space multi-batch quote fetches safely under it
        await new Promise(r => setTimeout(r, 1100));
      }
      const batch = keys.slice(i, i + chunkSize);
      const res = useGrouped
        ? await this._callTool(['market'], { mode: 'quote', instruments: batch })
        : await this._callTool(['get_quotes', 'get_quote'], def =>
            this._buildQuotesArgs(def, batch)
          );
      const data = res && typeof res === 'object' ? res.data || res : {};
      Object.assign(merged, data);
    }
    return merged;
  }

  _normalizeQuoteEntry(respKey, val, keyToSym) {
    if (!val || typeof val !== 'object') return null;
    const instToken = val.instrument_token ? String(val.instrument_token) : '';
    const colonSym = respKey.includes(':') ? respKey.split(':')[1].toUpperCase() : '';
    const sym = keyToSym.get(respKey) || this.symbolByInstrumentKey.get(instToken) || colonSym;
    if (!sym) return null;

    const ltp = Number(val.last_price || 0);
    if (!ltp) return null;
    const ohlc = val.ohlc || {};
    // Kite quote API puts previous trading day's close in ohlc.close
    const hasNetChg =
      val.net_change !== undefined && val.net_change !== null && !Number.isNaN(Number(val.net_change));
    const prevClose =
      Number(ohlc.close || 0) > 0
        ? Number(ohlc.close)
        : hasNetChg
        ? Number((ltp - Number(val.net_change)).toFixed(4))
        : ltp;
    const chgPct = prevClose > 0 ? ((ltp - prevClose) / prevClose) * 100 : 0;
    const tbq = Number(val.buy_quantity ?? val.total_buy_quantity ?? 0);
    const tsq = Number(val.sell_quantity ?? val.total_sell_quantity ?? 0);
    const { bookBuyPct, imb } = computeOrderBookStats(tbq, tsq);

    let depth = null;
    if (val.depth && (Array.isArray(val.depth.buy) || Array.isArray(val.depth.sell))) {
      depth = {
        buy: (val.depth.buy || []).map(l => ({ price: Number(l.price), quantity: Number(l.quantity) })),
        sell: (val.depth.sell || []).map(l => ({ price: Number(l.price), quantity: Number(l.quantity) })),
      };
    }

    const ltt = Date.parse(val.last_trade_time || '') || 0;
    const lastTradeDate = istDateStr(val.last_trade_time) || istDateStr(val.timestamp) || '';

    return {
      symbol: sym,
      instrumentKey: respKey || `NSE:${sym}`,
      ltp,
      prev: prevClose,
      chg_pct: Number(chgPct.toFixed(2)),
      open: Number(ohlc.open || ltp),
      high: Number(ohlc.high || ltp),
      low: Number(ohlc.low || ltp),
      volume: Number(val.volume || 0),
      vwap: Number(val.average_price || 0) || null,
      oi: Number(val.oi || 0) || null,
      tbq,
      tsq,
      book_buy_pct: bookBuyPct,
      imb,
      depth,
      ltt,
      lastTradeDate,
      ts: ltt || Date.parse(val.timestamp || '') || Date.now(),
    };
  }

  async fetchQuotes(symbols = []) {
    if (!this.isConnected()) throw new Error('Zerodha MCP not connected');
    await this.ensureInstruments();

    const keyToSym = new Map();
    const keys = [];
    for (const rawSym of symbols) {
      const sym = String(rawSym || '').toUpperCase().trim();
      if (!sym) continue;
      const key = this.getInstrumentKey(sym);
      keyToSym.set(key, sym);
      keys.push(key);
    }
    if (!keys.length) return {};

    const data = await this._fetchQuotesMap(keys);
    const out = {};
    for (const [respKey, val] of Object.entries(data)) {
      const q = this._normalizeQuoteEntry(respKey, val, keyToSym);
      if (q) out[q.symbol] = q;
    }

    this.lastTickAt = Date.now();
    this.lastError = null;
    return out;
  }

  async fetchIntradayCandles(symbol, unit = 'minutes', interval = 3) {
    if (!this.isConnected()) return null;
    const today = istDateStr(Date.now());
    return this.fetchSessionCandles(symbol, today, unit, interval);
  }

  async fetchSessionCandles(symbol, day, unit = 'minutes', interval = 1) {
    if (!this.isConnected()) return null;
    await this.ensureInstruments();
    const sym = String(symbol || '').toUpperCase().trim();
    let token = this.getInstrumentToken(sym);
    if (!token) {
      await this._resolveSymbolViaMcp(sym);
      token = this.getInstrumentToken(sym);
    }
    if (!token) return null;

    const kiteInterval = mapKiteInterval(unit, interval);
    return this._fetchCandlesByTokenOrKey(
      `NSE:${sym}`,
      token,
      kiteInterval,
      `${day} 09:15:00`,
      `${day} 15:30:00`
    );
  }

  async fetchOneDayCandles(symbol, interval = 5, { ttlMs = 45000 } = {}) {
    if (!this.isConnected()) return null;
    const normSym = String(symbol || '').trim().toUpperCase();
    if (!normSym) return null;

    const cacheKey = `${normSym}:${interval}`;
    const cached = this.candleCache.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.at < ttlMs) return cached.data;
    if (this.candleInFlight.has(cacheKey)) return this.candleInFlight.get(cacheKey);

    const work = (async () => {
      try {
        await this.ensureInstruments();
        let token = this.getInstrumentToken(normSym);
        if (!token) {
          await this._resolveSymbolViaMcp(normSym);
          token = this.getInstrumentToken(normSym);
        }
        if (!token) return null;

        const kiteInterval = mapKiteInterval('minutes', interval);
        const today = istDateStr(Date.now());
        let candles = await this._fetchCandlesByTokenOrKey(
          `NSE:${normSym}`,
          token,
          kiteInterval,
          `${today} 09:15:00`,
          formatIstDateTime(Date.now())
        ).catch(() => null);

        if (!candles || candles.length === 0) {
          for (const lookbackDays of [3, 10]) {
            const fromStr = `${istDateStr(Date.now() - lookbackDays * 86400000)} 09:15:00`;
            const toStr = `${today} 15:30:00`;
            const hist = await this._fetchCandlesByTokenOrKey(
              `NSE:${normSym}`,
              token,
              kiteInterval,
              fromStr,
              toStr
            );
            if (Array.isArray(hist) && hist.length > 0) {
              const latestDay = istDateStr(hist[hist.length - 1].ts);
              candles = hist.filter(b => istDateStr(b.ts) === latestDay);
              if (candles.length > 0) break;
            }
          }
        }

        if (candles && candles.length > 0) {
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

  async fetchOneDayCandlesBatch(symbols = [], interval = 5, { concurrency = 1, ttlMs = 45000, delayMs = 360 } = {}) {
    const out = new Map();
    if (!this.isConnected() || !Array.isArray(symbols) || symbols.length === 0) return out;
    await this.ensureInstruments();

    const unique = [];
    const seen = new Set();
    for (const s of symbols) {
      const sym = String(s || '').trim().toUpperCase();
      if (sym && !seen.has(sym)) {
        seen.add(sym);
        unique.push(sym);
      }
    }

    let cursor = 0;
    const workerCount = Math.min(Math.max(1, concurrency), unique.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < unique.length) {
        if (this.rateLimitedUntil && Date.now() < this.rateLimitedUntil) break;
        const sym = unique[cursor++];
        const bars = await this.fetchOneDayCandles(sym, interval, { ttlMs });
        if (bars && bars.length > 0) out.set(sym, bars);
        if (delayMs > 0 && cursor < unique.length) {
          await new Promise(r => setTimeout(r, delayMs));
        }
      }
    });
    await Promise.all(workers);
    return out;
  }

  async _pollStreamOnce() {
    if (!this._streamActive || this._streamInFlight || !this.isConnected() || !this.wsWantedKeys.length) {
      return;
    }
    this._streamInFlight = true;
    try {
      const keyToSym = new Map();
      for (const sym of this.wsWantedSymbols) {
        keyToSym.set(this.getInstrumentKey(sym), sym);
      }
      const data = await this._fetchQuotesMap(this.wsWantedKeys);
      const ticks = {};
      let count = 0;
      let futCount = 0;

      for (const [respKey, val] of Object.entries(data)) {
        const futSym = this.futureSymByKey.get(respKey);
        if (futSym && val) {
          const oi = Number(val.oi);
          if (Number.isFinite(oi) && oi > 0) {
            this.futureTicks.set(respKey, {
              sym: futSym,
              oi,
              ltp: Number(val.last_price) || null,
              cp: Number(val.ohlc?.close) || null,
              ts: Date.parse(val.last_trade_time || val.timestamp || '') || Date.now(),
            });
            futCount++;
          }
          continue;
        }

        const q = this._normalizeQuoteEntry(respKey, val, keyToSym);
        if (!q) continue;
        const bestBid = q.depth?.buy?.[0]?.price ?? null;
        const bestAsk = q.depth?.sell?.[0]?.price ?? null;
        const aggr = this.aggressor.update(q.symbol, {
          ltp: q.ltp,
          vtt: q.volume || null,
          bid: bestBid,
          ask: bestAsk,
          ts: q.ts,
        });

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

      if (count > 0 || futCount > 0) {
        if (count > 0) this.lastTickAt = Date.now();
        if (typeof this.onTickCallback === 'function') {
          this.onTickCallback(ticks, this.marketStatus, { futures: futCount });
        }
      }
    } catch {
      // handled in _callTool (sets authFailed / lastError)
    } finally {
      this._streamInFlight = false;
      if (this._streamActive && this.isConnected()) {
        const marketOpen = Boolean(getMarketStatus().open);
        const baseDelay = marketOpen ? this.pollIntervalMs : Math.max(this.pollIntervalMs, 60000);
        const backoffDelay =
          this.rateLimitedUntil && this.rateLimitedUntil > Date.now()
            ? this.rateLimitedUntil - Date.now() + 1000
            : 0;
        const delayMs = Math.max(baseDelay, backoffDelay);
        this._streamTimer = setTimeout(() => {
          this._pollStreamOnce().catch(() => {});
        }, delayMs);
      }
    }
  }

  /**
   * Starts a live MCP quote polling stream (MCP is request/response, so this mirrors
   * UpstoxClient.startWebSocket by polling get_quotes on the active symbols + futures).
   */
  async startWebSocket(symbols = [], onTick) {
    if (!this.isConnected()) return false;
    this.onTickCallback = onTick;
    await this.ensureInstruments();

    const syms = [];
    const eqKeys = [];
    for (const rawSym of symbols) {
      const sym = String(rawSym || '').toUpperCase().trim();
      if (!sym) continue;
      syms.push(sym);
      eqKeys.push(this.getInstrumentKey(sym));
    }

    this.futureSymByKey.clear();
    const futKeys = [];
    for (const sym of syms) {
      for (const f of this.activeFutures(sym)) {
        this.futureSymByKey.set(f.key, sym);
        futKeys.push(f.key);
      }
    }

    this.wsWantedSymbols = syms.slice(0, 500);
    this.wsWantedKeys = [...eqKeys.slice(0, 500), ...futKeys].slice(0, 1500);
    if (this.wsWantedKeys.length === 0) return false;

    this.stopWebSocket(false);
    this._streamActive = true;
    this.wsConnected = true;
    this._pollStreamOnce().catch(() => {});
    return true;
  }

  stopWebSocket(clearWanted = true) {
    this._streamActive = false;
    clearTimeout(this._streamTimer);
    this._streamTimer = null;
    this.wsConnected = false;
    if (clearWanted) {
      this.wsWantedKeys = [];
      this.wsWantedSymbols = [];
    }
  }
}

module.exports = {
  ZerodhaMcpClient,
  DEFAULT_MCP_URL,
  parseCsvLine,
  mapKiteInterval,
};
