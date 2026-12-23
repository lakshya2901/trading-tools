'use strict';

const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

/**
 * Parses an MCP `text/event-stream` response body into JSON-RPC payloads.
 * Supports multi-line `data:` blocks separated by blank lines.
 */
function parseSseJsonMessages(text) {
  const messages = [];
  const blocks = String(text || '').split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventType = 'message';
    const dataLines = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith(':')) continue;
      if (rawLine.startsWith('event:')) {
        eventType = rawLine.slice(6).trim();
      } else if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    if (!dataLines.length) continue;
    const rawData = dataLines.join('\n').trim();
    if (!rawData || rawData === '[DONE]') continue;
    try {
      messages.push({ event: eventType, data: JSON.parse(rawData) });
    } catch {
      messages.push({ event: eventType, raw: rawData });
    }
  }
  return messages;
}

/**
 * Unwraps an MCP `tools/call` result into a parsed JS value or throws on tool error.
 */
function unwrapMcpToolResult(result, toolName = 'mcp_tool') {
  if (!result || typeof result !== 'object') return result;

  let textOut = '';
  if (Array.isArray(result.content)) {
    textOut = result.content
      .filter(item => item && (item.type === 'text' || typeof item.text === 'string'))
      .map(item => String(item.text || ''))
      .join('\n')
      .trim();
  }

  let parsed = result.structuredContent !== undefined ? result.structuredContent : null;
  if (parsed === null && textOut) {
    parsed = tryParseJsonPayload(textOut);
  }

  if (result.isError) {
    const msg =
      (parsed && (parsed.error || parsed.message)) ||
      textOut ||
      `MCP tool ${toolName} returned an error`;
    const err = new Error(String(msg));
    err.mcpError = true;
    err.toolName = toolName;
    err.rawText = textOut;
    const loginUrl = extractFirstUrl(textOut);
    if (loginUrl) err.loginUrl = loginUrl;
    if (isAuthErrorText(err.message)) err.status = 401;
    throw err;
  }

  if (parsed !== null && parsed !== undefined) return parsed;
  if (textOut) return textOut;
  return result;
}

function tryParseJsonPayload(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;

  // Strip optional ```json ... ``` markdown code fences returned by some MCP wrappers
  const fenceMatch = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;

  if (
    (candidate.startsWith('{') && candidate.endsWith('}')) ||
    (candidate.startsWith('[') && candidate.endsWith(']'))
  ) {
    try {
      return JSON.parse(candidate);
    } catch {
      // fall through
    }
  }
  return null;
}

function extractFirstUrl(text) {
  const m = /https?:\/\/[^\s"'<>)\]]+/i.exec(String(text || ''));
  return m ? m[0] : '';
}

function isAuthErrorText(msg) {
  const s = String(msg || '').toLowerCase();
  return (
    s.includes('unauthorized') ||
    s.includes('not logged in') ||
    s.includes('please login') ||
    s.includes('session expired') ||
    s.includes('invalid token') ||
    s.includes('token expired') ||
    s.includes('access_token') ||
    s.includes('authenticate') ||
    s.includes('401') ||
    s.includes('403')
  );
}

/**
 * Lightweight MCP JSON-RPC 2.0 client supporting Streamable HTTP, legacy HTTP+SSE,
 * and stdio subprocesses (`mcp-remote` or local `kite-mcp-server` binary).
 */
class McpTransportClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.url = String(options.url || '').trim();
    this.transport = String(options.transport || 'auto').toLowerCase(); // 'auto' | 'http' | 'sse' | 'stdio'
    this.command = String(options.command || '').trim();
    this.args = Array.isArray(options.args) ? options.args.map(String) : [];
    this.env = options.env && typeof options.env === 'object' ? { ...options.env } : {};
    this.headers = options.headers && typeof options.headers === 'object' ? { ...options.headers } : {};
    this.accessToken = String(options.accessToken || '').trim();
    this.sessionId = String(options.sessionId || '').trim();
    this.requestTimeoutMs = Number(options.requestTimeoutMs || 30000);
    this.clientInfo = options.clientInfo || { name: 'tredye-flow-alerts', version: '1.0.0' };

    this._nextId = 1;
    this._initialized = false;
    this._initPromise = null;
    this._tools = new Map();

    // stdio state
    this._proc = null;
    this._stdoutBuf = '';
    this._pending = new Map();

    // legacy SSE state
    this._sseAbort = null;
    this._ssePostUrl = '';
  }

  get effectiveTransport() {
    if (this.transport !== 'auto') return this.transport;
    if (this.command) return 'stdio';
    if (this.url.endsWith('/sse')) return 'sse';
    return 'http';
  }

  setAccessToken(token) {
    this.accessToken = String(token || '').trim();
  }

  setSessionId(sessionId) {
    this.sessionId = String(sessionId || '').trim();
  }

  resetSession() {
    this._initialized = false;
    this._initPromise = null;
    this._tools.clear();
    this.sessionId = '';
    this.close();
  }

  close() {
    for (const [, entry] of this._pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('MCP transport closed'));
    }
    this._pending.clear();

    if (this._sseAbort) {
      try {
        this._sseAbort.abort();
      } catch {
        // ignore
      }
      this._sseAbort = null;
      this._ssePostUrl = '';
    }

    if (this._proc) {
      const proc = this._proc;
      this._proc = null;
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }

  _buildHttpHeaders(extra = {}) {
    const headers = {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...this.headers,
      ...extra,
    };
    if (this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }
    return headers;
  }

  async _sendHttpJsonRpc(payload, { isNotification = false } = {}) {
    if (!this.url) throw new Error('Zerodha MCP URL is not configured');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: this._buildHttpHeaders(),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const respSessionId = res.headers?.get?.('mcp-session-id');
      if (respSessionId) {
        this.sessionId = respSessionId.trim();
      }

      if (res.status === 202 && isNotification) {
        return null;
      }

      const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
      const bodyText = await res.text();

      if (res.status === 401 || res.status === 403) {
        const parsedErr = tryParseJsonPayload(bodyText);
        const wwwAuth = res.headers?.get?.('www-authenticate') || '';
        const rmMatch = /resource_metadata="([^"]+)"/i.exec(wwwAuth);
        const msg =
          parsedErr?.error?.message ||
          parsedErr?.message ||
          (bodyText && bodyText.length < 200 ? bodyText.trim() : '') ||
          `Zerodha MCP authentication required (HTTP ${res.status})`;
        const err = new Error(msg);
        err.status = res.status;
        if (wwwAuth) err.wwwAuthenticate = wwwAuth;
        if (rmMatch?.[1]) err.resourceMetadataUrl = rmMatch[1];
        const loginUrl = extractFirstUrl(bodyText);
        if (loginUrl) err.loginUrl = loginUrl;
        throw err;
      }

      if (res.status === 429) {
        const retryAfter = Number(res.headers?.get?.('retry-after'));
        const err = new Error('Zerodha MCP rate limited (HTTP 429)');
        err.status = 429;
        if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfterSec = retryAfter;
        throw err;
      }

      if (!res.ok) {
        const parsedErr = tryParseJsonPayload(bodyText);
        const msg =
          parsedErr?.error?.message ||
          parsedErr?.message ||
          `Zerodha MCP HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}`;
        const err = new Error(msg);
        err.status = res.status;
        throw err;
      }

      if (isNotification || !bodyText.trim()) return null;

      let rpcMsg = null;
      if (contentType.includes('text/event-stream')) {
        const events = parseSseJsonMessages(bodyText);
        for (const ev of events) {
          if (ev.data && (ev.data.id === payload.id || ev.data.result !== undefined || ev.data.error !== undefined)) {
            rpcMsg = ev.data;
            if (ev.data.id === payload.id) break;
          }
        }
      } else {
        rpcMsg = JSON.parse(bodyText);
        if (Array.isArray(rpcMsg)) {
          rpcMsg = rpcMsg.find(m => m && m.id === payload.id) || rpcMsg[0];
        }
      }

      if (!rpcMsg) return null;
      if (rpcMsg.error) {
        const err = new Error(rpcMsg.error.message || `MCP RPC error ${rpcMsg.error.code || ''}`);
        err.code = rpcMsg.error.code;
        if (rpcMsg.error.code === -32001 || isAuthErrorText(err.message)) err.status = 401;
        throw err;
      }
      return rpcMsg.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async _ensureSseConnected() {
    if (this._ssePostUrl && this._sseAbort) return this._ssePostUrl;
    if (!this.url) throw new Error('Zerodha MCP SSE URL is not configured');

    this._sseAbort = new AbortController();
    const headers = { Accept: 'text/event-stream', ...this.headers };
    if (this.accessToken) headers.Authorization = `Bearer ${this.accessToken}`;

    const res = await fetch(this.url, {
      method: 'GET',
      headers,
      signal: this._sseAbort.signal,
    });
    if (!res.ok || !res.body) {
      const err = new Error(`Zerodha MCP SSE connection failed (HTTP ${res.status})`);
      err.status = res.status;
      throw err;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const endpointPromise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for MCP SSE endpoint')), this.requestTimeoutMs);

      const pump = async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const parts = buffer.split(/\r?\n\r?\n/);
            buffer = parts.pop() || '';
            for (const block of parts) {
              if (!block.trim()) continue;
              let eventType = 'message';
              const dataLines = [];
              for (const line of block.split(/\r?\n/)) {
                if (line.startsWith('event:')) eventType = line.slice(6).trim();
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
              }
              const raw = dataLines.join('\n').trim();
              if (!raw) continue;
              if (eventType === 'endpoint') {
                const resolved = new URL(raw, this.url).toString();
                this._ssePostUrl = resolved;
                clearTimeout(timeout);
                resolve(resolved);
              } else {
                try {
                  const msg = JSON.parse(raw);
                  this._handleIncomingRpcMessage(msg);
                } catch {
                  // ignore non-JSON SSE comments/pings
                }
              }
            }
          }
        } catch (err) {
          clearTimeout(timeout);
          if (!this._ssePostUrl) reject(err);
        } finally {
          if (this._sseAbort) {
            this._ssePostUrl = '';
            this._sseAbort = null;
          }
        }
      };

      pump();
    });

    return endpointPromise;
  }

  async _sendSseJsonRpc(payload, { isNotification = false } = {}) {
    const postUrl = await this._ensureSseConnected();
    const res = await fetch(postUrl, {
      method: 'POST',
      headers: this._buildHttpHeaders(),
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`Zerodha MCP SSE POST failed (HTTP ${res.status}): ${text.slice(0, 160)}`);
      err.status = res.status;
      throw err;
    }

    if (isNotification) return null;

    // Some servers return direct JSON on POST; others push response over the SSE stream
    const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      const rpcMsg = await res.json();
      if (rpcMsg?.error) {
        const err = new Error(rpcMsg.error.message || 'MCP RPC error');
        err.code = rpcMsg.error.code;
        throw err;
      }
      return rpcMsg?.result;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(payload.id);
        reject(new Error(`MCP SSE timeout for ${payload.method}`));
      }, this.requestTimeoutMs);
      this._pending.set(payload.id, { resolve, reject, timer });
    });
  }

  _ensureStdioProcess() {
    if (this._proc && !this._proc.killed && this._proc.exitCode === null) return this._proc;
    if (!this.command) throw new Error('Zerodha MCP stdio command is not configured');

    const proc = spawn(this.command, this.args, {
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this._proc = proc;
    this._stdoutBuf = '';

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      this._stdoutBuf += chunk;
      const lines = this._stdoutBuf.split(/\r?\n/);
      this._stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          this._handleIncomingRpcMessage(msg);
        } catch {
          // ignore non-JSON stdout banner lines
        }
      }
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', chunk => {
      this.emit('stderr', String(chunk));
    });

    proc.on('exit', code => {
      if (this._proc === proc) this._proc = null;
      this._initialized = false;
      for (const [id, pending] of this._pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`Zerodha MCP process exited (code ${code})`));
        this._pending.delete(id);
      }
    });

    return proc;
  }

  async _sendStdioJsonRpc(payload, { isNotification = false } = {}) {
    const proc = this._ensureStdioProcess();
    const line = JSON.stringify(payload) + '\n';
    if (isNotification) {
      proc.stdin.write(line);
      return null;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(payload.id);
        reject(new Error(`Zerodha MCP stdio timeout for ${payload.method}`));
      }, this.requestTimeoutMs);
      this._pending.set(payload.id, { resolve, reject, timer });
      proc.stdin.write(line);
    });
  }

  _handleIncomingRpcMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id === undefined || msg.id === null) return;
    const entry = this._pending.get(msg.id);
    if (!entry) return;
    this._pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      const err = new Error(msg.error.message || `MCP RPC error ${msg.error.code || ''}`);
      err.code = msg.error.code;
      if (isAuthErrorText(err.message)) err.status = 401;
      entry.reject(err);
    } else {
      entry.resolve(msg.result);
    }
  }

  async request(method, params = {}) {
    const id = this._nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    const mode = this.effectiveTransport;
    if (mode === 'stdio') return this._sendStdioJsonRpc(payload);
    if (mode === 'sse') return this._sendSseJsonRpc(payload);
    return this._sendHttpJsonRpc(payload);
  }

  async notify(method, params = {}) {
    const payload = { jsonrpc: '2.0', method, params };
    const mode = this.effectiveTransport;
    if (mode === 'stdio') return this._sendStdioJsonRpc(payload, { isNotification: true });
    if (mode === 'sse') return this._sendSseJsonRpc(payload, { isNotification: true });
    return this._sendHttpJsonRpc(payload, { isNotification: true });
  }

  async ensureInitialized(force = false) {
    if (this._initialized && !force) return;
    if (this._initPromise && !force) return this._initPromise;

    this._initPromise = (async () => {
      if (force) {
        this._initialized = false;
        this._tools.clear();
        this.sessionId = '';
      }

      // If we already hold a persisted MCP session ID, try tools/list directly first
      if (this.sessionId && !force) {
        try {
          const listRes = await this.request('tools/list', {});
          this._tools.clear();
          for (const t of listRes?.tools || []) {
            if (t?.name) this._tools.set(t.name, t);
          }
          this._initialized = true;
          return;
        } catch {
          this.sessionId = '';
        }
      }

      await this.request('initialize', {
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: this.clientInfo,
      });
      await this.notify('notifications/initialized', {});
      const listRes = await this.request('tools/list', {});
      this._tools.clear();
      for (const t of listRes?.tools || []) {
        if (t?.name) this._tools.set(t.name, t);
      }
      this._initialized = true;
    })();

    try {
      await this._initPromise;
    } finally {
      this._initPromise = null;
    }
  }

  getToolNames() {
    return [...this._tools.keys()];
  }

  getToolDefinition(candidates) {
    const list = Array.isArray(candidates) ? candidates : [candidates];
    for (const name of list) {
      if (this._tools.has(name)) return this._tools.get(name);
    }
    return null;
  }

  async callTool(nameOrCandidates, argsOrBuilder = {}) {
    await this.ensureInitialized();
    const candidates = Array.isArray(nameOrCandidates) ? nameOrCandidates : [nameOrCandidates];
    let toolDef = this.getToolDefinition(candidates);
    let toolName = toolDef?.name || candidates[0];

    const args = typeof argsOrBuilder === 'function' ? argsOrBuilder(toolDef) : argsOrBuilder;
    try {
      const result = await this.request('tools/call', {
        name: toolName,
        arguments: args || {},
      });
      return unwrapMcpToolResult(result, toolName);
    } catch (err) {
      // If session expired on server, re-initialize once and retry
      if (err.status === 404 || /session/i.test(err.message) && !err.mcpError) {
        this.sessionId = '';
        await this.ensureInitialized(true);
        toolDef = this.getToolDefinition(candidates);
        toolName = toolDef?.name || candidates[0];
        const retryArgs = typeof argsOrBuilder === 'function' ? argsOrBuilder(toolDef) : argsOrBuilder;
        const retryRes = await this.request('tools/call', {
          name: toolName,
          arguments: retryArgs || {},
        });
        return unwrapMcpToolResult(retryRes, toolName);
      }
      throw err;
    }
  }
}

module.exports = {
  McpTransportClient,
  parseSseJsonMessages,
  unwrapMcpToolResult,
  tryParseJsonPayload,
  extractFirstUrl,
  isAuthErrorText,
};
