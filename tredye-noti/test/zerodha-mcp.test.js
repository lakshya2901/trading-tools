'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');

const {
  McpTransportClient,
  parseSseJsonMessages,
  unwrapMcpToolResult,
} = require('../src/zerodha/mcp-transport');
const { ZerodhaMcpClient, parseCsvLine, mapKiteInterval } = require('../src/zerodha/mcp-client');
const { TredyeFlowService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');

/**
 * Spawns an in-process mock MCP Streamable HTTP server for realistic end-to-end testing.
 */
async function startMockMcpServer({ requireAuth = false } = {}) {
  let authed = !requireAuth;
  let callLog = [];

  const tools = [
    {
      name: 'login',
      description: 'Login to Kite',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'get_profile',
      description: 'Get user profile',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'search_instruments',
      description: 'Search instruments',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          exchange: { type: 'string' },
          limit: { type: 'number' },
        },
      },
    },
    {
      name: 'get_quotes',
      description: 'Get live quotes',
      inputSchema: {
        type: 'object',
        properties: {
          instruments: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    {
      name: 'get_historical_data',
      description: 'Get historical candles',
      inputSchema: {
        type: 'object',
        properties: {
          instrument_token: { type: 'number' },
          from_date: { type: 'string' },
          to_date: { type: 'string' },
          interval: { type: 'string' },
          oi: { type: 'boolean' },
        },
      },
    },
  ];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    const rpc = body ? JSON.parse(body) : {};

    if (rpc.method === 'initialize') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'sess-kite-test-123',
      });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'mock-kite-mcp', version: '1.0.0' },
          },
        })
      );
      return;
    }

    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }

    if (rpc.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools } }));
      return;
    }

    if (rpc.method === 'tools/call') {
      const name = rpc.params?.name;
      const args = rpc.params?.arguments || {};
      callLog.push({ name, args, headers: req.headers });

      if (name === 'login') {
        authed = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: 'Please open https://kite.trade/connect/login?api_key=mockkite&v=3 to authorize.',
                },
              ],
            },
          })
        );
        return;
      }

      if (!authed && !String(req.headers.authorization || '').includes('valid-bearer')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'Unauthorized: please login at https://kite.trade/connect/login?api_key=mockkite&v=3',
                },
              ],
            },
          })
        );
        return;
      }

      if (name === 'get_profile') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    user_id: 'ZD1234',
                    user_name: 'Zerodha Trader',
                    email: 'trader@example.com',
                  }),
                },
              ],
            },
          })
        );
        return;
      }

      if (name === 'search_instruments') {
        const q = String(args.query || '').toUpperCase();
        const ex = String(args.exchange || 'NSE').toUpperCase();
        const records =
          ex === 'NFO'
            ? [
                {
                  instrument_token: 12345001,
                  exchange_token: '48222',
                  tradingsymbol: `${q}26DECFUT`,
                  name: q,
                  expiry: '2026-12-31',
                  lot_size: 250,
                  instrument_type: 'FUT',
                  segment: 'NFO-FUT',
                  exchange: 'NFO',
                },
                {
                  instrument_token: 12345002,
                  exchange_token: '48223',
                  tradingsymbol: `${q}27JANFUT`,
                  name: q,
                  expiry: '2027-01-28',
                  lot_size: 250,
                  instrument_type: 'FUT',
                  segment: 'NFO-FUT',
                  exchange: 'NFO',
                },
              ]
            : [
                {
                  instrument_token: 738561,
                  exchange_token: '2885',
                  tradingsymbol: q,
                  name: `${q} LTD`,
                  lot_size: 1,
                  instrument_type: 'EQ',
                  segment: 'NSE',
                  exchange: 'NSE',
                },
              ];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: JSON.stringify(records) }] },
          })
        );
        return;
      }

      if (name === 'get_quotes') {
        const list = Array.isArray(args.instruments) ? args.instruments : [];
        const payload = {};
        for (const key of list) {
          if (key.startsWith('NFO:')) {
            payload[key] = {
              instrument_token: 12345001,
              last_price: 2910.5,
              ohlc: { open: 2880, high: 2920, low: 2875, close: 2870 },
              oi: 4500000,
              last_trade_time: '2026-12-11T15:20:00+05:30',
            };
          } else {
            payload[key] = {
              instrument_token: 738561,
              last_price: 2905.0,
              ohlc: { open: 2860, high: 2912, low: 2855, close: 2850 },
              net_change: 55.0,
              volume: 4200000,
              average_price: 2888.4,
              buy_quantity: 180000,
              sell_quantity: 120000,
              depth: {
                buy: [{ price: 2904.8, quantity: 500, orders: 3 }],
                sell: [{ price: 2905.2, quantity: 300, orders: 2 }],
              },
              last_trade_time: '2026-12-11T15:20:00+05:30',
            };
          }
        }
        // Return over Streamable HTTP SSE frame to exercise SSE parser too
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{ type: 'text', text: '```json\n' + JSON.stringify(payload) + '\n```' }],
            },
          })}\n\n`
        );
        return;
      }

      if (name === 'get_historical_data') {
        const isDay = args.interval === 'day';
        const bars = isDay
          ? [
              { date: '2026-12-09T00:00:00+05:30', open: 2800, high: 2850, low: 2790, close: 2840, volume: 3000000, oi: 4000000 },
              { date: '2026-12-10T00:00:00+05:30', open: 2840, high: 2875, low: 2830, close: 2870, volume: 3200000, oi: 4200000 },
            ]
          : [
              { date: '2026-12-11T09:15:00+05:30', open: 2860, high: 2870, low: 2855, close: 2868, volume: 120000, oi: 0 },
              { date: '2026-12-11T09:20:00+05:30', open: 2868, high: 2882, low: 2865, close: 2880, volume: 145000, oi: 0 },
              { date: '2026-12-11T09:25:00+05:30', open: 2880, high: 2905, low: 2878, close: 2900, volume: 190000, oi: 0 },
            ];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: JSON.stringify(bars) }] },
          })
        );
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    callLog,
    setAuthed: v => {
      authed = v;
    },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('MCP transport helpers parse SSE payloads, fenced JSON, and auth errors cleanly', () => {
  const events = parseSseJsonMessages(
    'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n'
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].data.result.ok, true);

  const parsedFence = unwrapMcpToolResult({
    content: [{ type: 'text', text: '```json\n{"last_price":123.45}\n```' }],
  });
  assert.equal(parsedFence.last_price, 123.45);

  assert.throws(
    () =>
      unwrapMcpToolResult(
        {
          isError: true,
          content: [{ type: 'text', text: 'Session expired. Login at https://kite.trade/connect/login?v=3' }],
        },
        'get_quotes'
      ),
    err => err.status === 401 && err.loginUrl === 'https://kite.trade/connect/login?v=3'
  );
});

test('McpTransportClient supports stdio subprocess JSON-RPC lifecycle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-stdio-'));
  const serverScript = path.join(tmpDir, 'mock-stdio-mcp.js');
  fs.writeFileSync(
    serverScript,
    `
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => {
        buf += chunk;
        const lines = buf.split(/\\r?\\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26' } }) + '\\n');
          } else if (msg.method === 'tools/list') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'get_profile', inputSchema: {} }] } }) + '\\n');
          } else if (msg.method === 'tools/call') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"user_id":"STDIO1"}' }] } }) + '\\n');
          }
        }
      });
    `
  );

  const client = new McpTransportClient({
    transport: 'stdio',
    command: process.execPath,
    args: [serverScript],
  });

  try {
    const prof = await client.callTool('get_profile', {});
    assert.equal(prof.user_id, 'STDIO1');
    assert.deepEqual(client.getToolNames(), ['get_profile']);
  } finally {
    client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ZerodhaMcpClient parses Kite CSV instruments, computes activeFutures, and normalizes quotes & candles', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zerodha-mcp-unit-'));
  const mockMcp = await startMockMcpServer({ requireAuth: false });

  try {
    const client = new ZerodhaMcpClient({
      mcpUrl: mockMcp.url,
      accessToken: 'valid-bearer',
      useMcpInstrumentsOnly: true,
      tokenFile: path.join(tmpDir, 'token.json'),
      instrumentsFile: path.join(tmpDir, 'instruments.json'),
    });

    // CSV parser handles quoted names with commas
    const cols = parseCsvLine('738561,2885,RELIANCE,"RELIANCE, IND LTD",0,,0,0.05,1,EQ,NSE,NSE');
    assert.equal(cols[3], 'RELIANCE, IND LTD');
    assert.equal(mapKiteInterval('minutes', 3), '3minute');
    assert.equal(mapKiteInterval('days', 1), 'day');

    const csv = [
      'instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange',
      '738561,2885,RELIANCE,"RELIANCE INDUSTRIES",0,,0,0.05,1,EQ,NSE,NSE',
      '12345001,48222,RELIANCE26DECFUT,"RELIANCE",0,2026-12-31,0,0.05,250,FUT,NFO-FUT,NFO',
      '12345002,48223,RELIANCE27JANFUT,"RELIANCE",0,2027-01-28,0,0.05,250,FUT,NFO-FUT,NFO',
    ].join('\n');

    client._ingestInstrumentRecords(client._parseKiteInstrumentsCsv(csv));
    assert.equal(client.getInstrumentKey('reliance'), 'NSE:RELIANCE');
    assert.equal(client.getInstrumentToken('RELIANCE'), 738561);

    const futs = client.activeFutures('RELIANCE', Date.parse('2026-12-13T00:00:00Z'));
    assert.equal(futs.length, 2);
    assert.equal(futs[0].key, 'NFO:RELIANCE26DECFUT');
    assert.equal(futs[1].key, 'NFO:RELIANCE27JANFUT');

    const quotes = await client.fetchQuotes(['RELIANCE']);
    assert.equal(quotes.RELIANCE.ltp, 2905);
    assert.equal(quotes.RELIANCE.prev, 2850);
    assert.equal(quotes.RELIANCE.vwap, 2888.4);
    assert.equal(quotes.RELIANCE.tbq, 180000);
    assert.equal(quotes.RELIANCE.tsq, 120000);
    assert.equal(quotes.RELIANCE.book_buy_pct, 60);
    assert.equal(quotes.RELIANCE.imb, 20);
    assert.equal(quotes.RELIANCE.depth.buy[0].price, 2904.8);
    assert.equal(quotes.RELIANCE.lastTradeDate, '2026-12-11');

    const candles = await client.fetchOneDayCandles('RELIANCE', 5);
    assert.equal(candles.length, 3);
    assert.ok(candles[0].ts < candles[1].ts);
    assert.equal(candles[2].c, 2900);

    const daily = await client.fetchDailyCandlesByKey('NFO:RELIANCE26DECFUT', '2026-12-01', '2026-12-11');
    assert.equal(daily.length, 2);
    assert.equal(daily[1].oi, 4200000);

    // Live polling stream feeds ticks + futures OI + liveFuturesOi()
    const received = [];
    const started = await client.startWebSocket(['RELIANCE'], (ticks, _ms, extra) => {
      received.push({ ticks, extra });
    });
    assert.equal(started, true);
    await new Promise(resolve => setTimeout(resolve, 120));
    client.stopWebSocket();

    assert.ok(received.length >= 1);
    assert.equal(received[0].ticks.RELIANCE.ltp, 2905);
    assert.equal(received[0].extra.futures, 2);
    const liveOi = client.liveFuturesOi('RELIANCE', Date.parse('2026-12-13T00:00:00Z'));
    assert.equal(liveOi.oi, 9000000);
  } finally {
    await mockMcp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Zerodha MCP endpoints, OAuth login flow, provider switching, and live poll work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zerodha-mcp-e2e-'));
  const mockMcp = await startMockMcpServer({ requireAuth: true });
  const envPath = path.join(tmpDir, '.env');
  let server;
  let svc;

  try {
    svc = new TredyeFlowService({
      demo: true,
      dryRun: true,
      dbPath: path.join(tmpDir, 'flow.sqlite'),
      envPath,
      zerodhaMcp: {
        mcpUrl: mockMcp.url,
        useMcpInstrumentsOnly: true,
        pollIntervalMs: 1000,
        tokenFile: path.join(tmpDir, 'zerodha-token.json'),
        instrumentsFile: path.join(tmpDir, 'zerodha-instruments.json'),
      },
    });

    const created = createDashboardServer(svc);
    server = created.server;
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    // Before login, verify fails with 401 and returns loginUrl
    const preVerify = await fetch(`${base}/api/zerodha/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(preVerify.status, 401);
    const preJson = await preVerify.json();
    assert.match(preJson.loginUrl, /kite\.trade\/connect\/login/);

    // Initiate MCP login
    const loginRes = await fetch(`${base}/api/zerodha/login`, { method: 'POST' });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.match(loginJson.loginUrl, /kite\.trade\/connect\/login/);

    // Verify & activate Zerodha MCP
    const verifyRes = await fetch(`${base}/api/zerodha/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activate: true }),
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = await verifyRes.json();
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.marketProvider, 'zerodha_mcp');
    assert.equal(verifyJson.status.connected, true);
    assert.equal(verifyJson.status.user.userId, 'ZD1234');
    assert.ok(fs.readFileSync(envPath, 'utf8').includes('MARKET_DATA_PROVIDER=zerodha_mcp'));

    // Pre-populate RELIANCE instrument token via MCP search_instruments & run a poll cycle
    await svc.zerodhaMcp._resolveSymbolViaMcp('RELIANCE');
    await svc.runPollCycle({ forceDemo: true, manual: true });
    // Zerodha's live prices land on the demo sample's stocks, but the sample stays labelled a sample
    assert.equal(svc.state.sourceMode, 'DEMO_REPLAY');
    assert.equal(svc.state.universeSource, 'SAMPLE');
    const rel = svc.state.stocksBySymbol.get('RELIANCE');
    assert.equal(rel.ltp, 2905);

    const snap = await svc.getOrderBlockFunnelSnapshot({ sector: 'ALL', side: 'ALL', sort: 'MAX_GAINS' });
    assert.ok(snap.stocks.length > 0);

    // Settings HTML exposes Zerodha MCP UI alongside Upstox
    const settingsHtml = await (await fetch(`${base}/app/settings`)).text();
    assert.ok(settingsHtml.includes('id="zerodhaMcpForm"'));
    assert.ok(settingsHtml.includes('id="marketProviderSelect"'));

    // Disconnect clears session
    const discRes = await fetch(`${base}/api/zerodha/disconnect`, { method: 'POST' });
    assert.equal(discRes.status, 200);
    const discJson = await discRes.json();
    assert.equal(discJson.status.connected, false);
  } finally {
    svc?.zerodhaMcp?.stopWebSocket();
    if (server) await new Promise(resolve => server.close(resolve));
    if (svc?.store) svc.store.close();
    await mockMcp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Zerodha MCP OAuth 2.1 flow handles HTTP 401 WWW-Authenticate, DCR, PKCE S256, and /api/zerodha/callback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zerodha-mcp-oauth2-'));
  const envPath = path.join(tmpDir, '.env');
  let registeredClientId = '';
  let lastChallenge = '';
  const issuedToken = 'mcp-oauth2-bearer-token-999';

  const oauthMcpServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    const origin = `http://${req.headers.host}`;

    if (reqUrl.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          authorization_servers: [origin],
          bearer_methods_supported: ['header'],
          resource: `${origin}/mcp`,
          scopes_supported: ['default'],
        })
      );
      return;
    }

    if (reqUrl.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          code_challenge_methods_supported: ['S256'],
          grant_types_supported: ['authorization_code'],
          response_types_supported: ['code'],
          token_endpoint_auth_methods_supported: ['none'],
        })
      );
      return;
    }

    if (reqUrl.pathname === '/register' && req.method === 'POST') {
      const parsed = JSON.parse(body);
      assert.equal(parsed.token_endpoint_auth_method, 'none');
      registeredClientId = 'dcr-client-42';
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ client_id: registeredClientId }));
      return;
    }

    if (reqUrl.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(body);
      assert.equal(form.get('grant_type'), 'authorization_code');
      assert.equal(form.get('code'), 'auth-code-abc');
      assert.equal(form.get('client_id'), registeredClientId);
      const verifier = form.get('code_verifier');
      const expectedChallenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      assert.equal(expectedChallenge, lastChallenge);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: issuedToken, token_type: 'Bearer', expires_in: 3600 }));
      return;
    }

    if (reqUrl.pathname === '/mcp') {
      if (req.headers.authorization !== `Bearer ${issuedToken}`) {
        res.writeHead(401, {
          'Content-Type': 'text/plain',
          'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        });
        res.end('no bearer token');
        return;
      }

      const rpc = JSON.parse(body);
      if (rpc.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'oauth-sess-1' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }));
        return;
      }
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (rpc.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { tools: [{ name: 'get_profile', inputSchema: {} }] },
          })
        );
        return;
      }
      if (rpc.method === 'tools/call' && rpc.params?.name === 'get_profile') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: '{"user_id":"OAUTH1","user_name":"Hosted MCP User"}' }] },
          })
        );
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => oauthMcpServer.listen(0, '127.0.0.1', resolve));
  const mcpBase = `http://127.0.0.1:${oauthMcpServer.address().port}`;
  let server;
  let svc;

  try {
    svc = new TredyeFlowService({
      demo: true,
      dryRun: true,
      dbPath: path.join(tmpDir, 'flow.sqlite'),
      envPath,
      zerodhaMcp: {
        mcpUrl: `${mcpBase}/mcp`,
        useMcpInstrumentsOnly: true,
        tokenFile: path.join(tmpDir, 'zerodha-token.json'),
        instrumentsFile: path.join(tmpDir, 'zerodha-instruments.json'),
      },
    });
    const created = createDashboardServer(svc);
    server = created.server;
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const appBase = `http://127.0.0.1:${server.address().port}`;

    // Login triggers 401 -> OAuth protected resource discovery -> DCR -> PKCE authorize URL
    const loginRes = await fetch(`${appBase}/api/zerodha/login`, { method: 'POST' });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.equal(loginJson.authMode, 'oauth2');

    const authUrl = new URL(loginJson.loginUrl);
    assert.equal(authUrl.origin, mcpBase);
    assert.equal(authUrl.pathname, '/authorize');
    assert.equal(authUrl.searchParams.get('client_id'), 'dcr-client-42');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authUrl.searchParams.get('redirect_uri'), `${appBase}/api/zerodha/callback`);
    lastChallenge = authUrl.searchParams.get('code_challenge');
    const state = authUrl.searchParams.get('state');

    // Simulate Kite redirecting back to /api/zerodha/callback
    const cbRes = await fetch(`${appBase}/api/zerodha/callback?code=auth-code-abc&state=${encodeURIComponent(state)}`);
    assert.equal(cbRes.status, 200);
    const cbHtml = await cbRes.text();
    assert.match(cbHtml, /Hosted MCP User/);

    assert.equal(svc.zerodhaMcp.isConnected(), true);
    assert.equal(svc.marketProvider, 'zerodha_mcp');
    const envText = fs.readFileSync(envPath, 'utf8');
    assert.ok(envText.includes(`ZERODHA_ACCESS_TOKEN=${issuedToken}`));
    assert.ok(envText.includes('MARKET_DATA_PROVIDER=zerodha_mcp'));
  } finally {
    svc?.zerodhaMcp?.stopWebSocket();
    if (server) await new Promise(resolve => server.close(resolve));
    if (svc?.store) svc.store.close();
    await new Promise(resolve => oauthMcpServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ZerodhaMcpClient supports grouped mcp.kite.trade tools (market, portfolio) and persisted Mcp-Session-Id', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zerodha-mcp-grouped-'));
  let initCount = 0;

  const groupedServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));

    if (rpc.method === 'initialize') {
      if (req.headers['mcp-session-id']) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: 0, message: 'duplicate "initialize" received' } }));
        return;
      }
      initCount++;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'grouped-sess-1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }));
      return;
    }

    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }

    if (rpc.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [
              { name: 'portfolio', inputSchema: { type: 'object', properties: { mode: { type: 'string' } } } },
              { name: 'market', inputSchema: { type: 'object', properties: { mode: { type: 'string' } } } },
              { name: 'session', inputSchema: { type: 'object', properties: { mode: { type: 'string' } } } },
            ],
          },
        })
      );
      return;
    }

    if (rpc.method === 'tools/call') {
      const { name, arguments: args } = rpc.params;
      let payload = {};
      if (name === 'portfolio' && args.mode === 'profile') {
        payload = { user_id: 'GRP1', user_name: 'Grouped Profile User', email: 'g@example.com' };
      } else if (name === 'market' && args.mode === 'search') {
        payload = {
          data: [
            {
              instrument_token: 738561,
              exchange_token: '2885',
              tradingsymbol: 'RELIANCE',
              name: 'RELIANCE INDUSTRIES',
              lot_size: 1,
              instrument_type: 'EQ',
              segment: 'NSE',
              exchange: 'NSE',
            },
          ],
        };
      } else if (name === 'market' && args.mode === 'quote') {
        payload = {
          data: {
            'NSE:RELIANCE': {
              instrument_token: 738561,
              last_price: 1284.7,
              ohlc: { open: 1274, high: 1291, low: 1269, close: 1278.8 },
              volume: 5000000,
              average_price: 1281.2,
              buy_quantity: 20000,
              sell_quantity: 10000,
              last_trade_time: '2026-12-11T15:59:43+05:30',
            },
          },
        };
      } else if (name === 'market' && args.mode === 'historical') {
        assert.equal(typeof args.instrument_token, 'number');
        payload = {
          data: [
            { date: '2026-12-11T09:15:00+05:30', open: 1274, high: 1284, low: 1269, close: 1280, volume: 950000, oi: 0 },
            { date: '2026-12-11T09:20:00+05:30', open: 1280, high: 1285, low: 1277, close: 1284.7, volume: 250000, oi: 0 },
          ],
        };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
        })
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => groupedServer.listen(0, '127.0.0.1', resolve));
  const mcpUrl = `http://127.0.0.1:${groupedServer.address().port}/mcp`;

  try {
    // Pass an already-persisted sessionId — ensureInitialized should reuse tools/list without duplicate initialize
    const client = new ZerodhaMcpClient({
      mcpUrl,
      accessToken: 'tok-123',
      sessionId: 'grouped-sess-1',
      useMcpInstrumentsOnly: true,
      tokenFile: path.join(tmpDir, 'token.json'),
      instrumentsFile: path.join(tmpDir, 'instruments.json'),
    });

    await client.refreshProfile();
    assert.equal(initCount, 0);
    assert.equal(client.getStatus().user.userName, 'Grouped Profile User');

    await client._resolveSymbolViaMcp('RELIANCE');
    const quotes = await client.fetchQuotes(['RELIANCE']);
    assert.equal(quotes.RELIANCE.ltp, 1284.7);
    assert.equal(quotes.RELIANCE.prev, 1278.8);

    const bars = await client.fetchOneDayCandles('RELIANCE', 5);
    assert.equal(bars.length, 2);
    assert.equal(bars[1].c, 1284.7);

    // Legacy symbol alias (TATAMOTORS -> TMCV) resolves key and token cleanly
    client._ingestInstrumentRecords([
      {
        instrument_token: 194504193,
        exchange_token: '7597',
        tradingsymbol: 'TMCV',
        name: 'TATA MOTORS',
        lot_size: 1,
        instrument_type: 'EQ',
        segment: 'NSE',
        exchange: 'NSE',
      },
    ]);
    assert.equal(client.getInstrumentKey('TATAMOTORS'), 'NSE:TMCV');
    assert.equal(client.getInstrumentToken('TATAMOTORS'), 194504193);
  } finally {
    await new Promise(resolve => groupedServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Security: POST /api/zerodha/config blocks mcpCommand/mcpArgs and Host middleware blocks DNS rebinding', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zerodha-sec-'));
  const envPath = path.join(tmpDir, '.env');
  let server;
  let svc;

  try {
    svc = new TredyeFlowService({
      demo: true,
      dryRun: true,
      dbPath: path.join(tmpDir, 'flow.sqlite'),
      envPath,
      zerodhaMcp: {
        mcpUrl: 'https://mcp.kite.trade/mcp',
        tokenFile: path.join(tmpDir, 'zerodha-token.json'),
        instrumentsFile: path.join(tmpDir, 'zerodha-instruments.json'),
      },
    });
    const created = createDashboardServer(svc);
    server = created.server;
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    // Reject mcpCommand / mcpArgs / stdio via API
    const cmdRes = await fetch(`${base}/api/zerodha/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcpCommand: '/bin/sh', mcpArgs: ['-c', 'id'] }),
    });
    assert.equal(cmdRes.status, 400);

    const stdioRes = await fetch(`${base}/api/zerodha/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcpTransport: 'stdio' }),
    });
    assert.equal(stdioRes.status, 400);

    const badUrlRes = await fetch(`${base}/api/zerodha/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcpUrl: 'file:///etc/passwd' }),
    });
    assert.equal(badUrlRes.status, 400);

    // Programmatic updateConfig / updateZerodhaMcpConfig also ignore mcpCommand / mcpArgs
    svc.updateZerodhaMcpConfig({ mcpCommand: '/bin/sh', mcpArgs: ['-c', 'id'], mcpUrl: 'https://mcp.kite.trade/mcp' });
    assert.equal(svc.zerodhaMcp.mcpCommand, '');
    assert.deepEqual(svc.zerodhaMcp.mcpArgs, []);
    const envTxt = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
    assert.equal(envTxt.includes('ZERODHA_MCP_COMMAND'), false);
    assert.equal(envTxt.includes('ZERODHA_MCP_ARGS'), false);

    // Host-header DNS rebinding check (raw http.request so Host header can be spoofed)
    const sendWithHost = hostHeader =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/zerodha/status',
            method: 'GET',
            headers: hostHeader ? { Host: hostHeader } : {},
          },
          res => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          }
        );
        req.on('error', reject);
        req.end();
      });

    assert.equal(await sendWithHost(`evil.example:${port}`), 403);
    assert.equal(await sendWithHost('127.0.0.1:9999'), 403);
    assert.equal(await sendWithHost(`localhost:${port}`), 200);
    assert.equal(await sendWithHost(`127.0.0.1:${port}`), 200);

    // Line-break injection in apiKey or mcpUrl is refused (400) and nothing is written to .env
    const beforeEnv = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
    const nlKeyRes = await fetch(`${base}/api/zerodha/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: 'abc\nZERODHA_MCP_COMMAND=evil' }),
    });
    assert.equal(nlKeyRes.status, 400);

    const nlUrlRes = await fetch(`${base}/api/zerodha/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcpUrl: 'https://mcp.kite.trade/mcp\nZERODHA_MCP_COMMAND=evil' }),
    });
    assert.equal(nlUrlRes.status, 400);
    assert.equal(fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '', beforeEnv);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (svc?.store) svc.store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Security: .env stdio transport is preserved across Login/Verify config updates', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zerodha-stdio-keep-'));
  const envPath = path.join(tmpDir, '.env');
  fs.writeFileSync(
    envPath,
    'ZERODHA_MCP_TRANSPORT=stdio\nZERODHA_MCP_COMMAND=npx\nZERODHA_MCP_ARGS=["mcp-remote"]\n'
  );
  let server;
  let svc;

  try {
    svc = new TredyeFlowService({
      demo: true,
      dryRun: true,
      dbPath: path.join(tmpDir, 'flow.sqlite'),
      envPath,
      zerodhaMcp: {
        mcpTransport: 'stdio',
        mcpCommand: 'npx',
        mcpArgs: ['mcp-remote'],
        tokenFile: path.join(tmpDir, 'zerodha-token.json'),
        instrumentsFile: path.join(tmpDir, 'zerodha-instruments.json'),
      },
    });
    const created = createDashboardServer(svc);
    server = created.server;
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    // Even if a client sends mcpTransport: 'auto', .env stdio setup must remain intact
    const res = await fetch(`${base}/api/zerodha/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcpUrl: 'https://mcp.kite.trade/mcp', mcpTransport: 'auto' }),
    });
    assert.equal(res.status, 200);
    assert.equal(svc.zerodhaMcp.mcpTransport, 'stdio');
    assert.equal(svc.zerodhaMcp.getStatus().mcpTransport, 'stdio');
    const envTxt = fs.readFileSync(envPath, 'utf8');
    assert.match(envTxt, /^ZERODHA_MCP_TRANSPORT=stdio$/m);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (svc?.store) svc.store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
