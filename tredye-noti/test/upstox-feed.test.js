'use strict';

// The Upstox live feed allows 2 connections per user (5 with Upstox Plus) across every app, and
// answers further handshakes with HTTP 403. These tests pin down that the client never holds more
// than one socket, and backs off instead of knocking every few seconds when it is refused.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { WebSocketServer } = require('ws');
const { UpstoxClient } = require('../src/upstox/client');

const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (cond, ms = 2000) => {
  for (let t = 0; t < ms && !cond(); t += 20) await wait(20);
  return cond();
};

async function feedServer(t) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => wss.once('listening', resolve));
  const srv = { url: `ws://127.0.0.1:${wss.address().port}/feed`, opened: 0, closed: 0 };
  wss.on('connection', sock => {
    srv.opened += 1;
    sock.on('close', () => (srv.closed += 1));
  });
  srv.live = () => srv.opened - srv.closed;
  t.after(() => {
    for (const c of wss.clients) c.terminate();
    return new Promise(resolve => wss.close(resolve));
  });
  return srv;
}

async function refusingServer(t) {
  const server = http.createServer();
  const srv = { tries: 0 };
  server.on('upgrade', (_req, socket) => {
    srv.tries += 1;
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  srv.url = `ws://127.0.0.1:${server.address().port}/feed`;
  t.after(() => new Promise(resolve => server.close(resolve)));
  return srv;
}

function makeClient(t, target, { authorizeDelayMs = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-feed-'));
  const up = new UpstoxClient({ tokenFile: path.join(dir, 't.json'), instrumentsFile: path.join(dir, 'i.json') });
  up.isConnected = () => true;
  up.accessToken = 'test-token';
  up.ensureInstruments = async () => {};
  up.getInstrumentKey = sym => `NSE_EQ|${sym}`;
  up.activeFutures = () => [];
  up.authorizeCalls = 0;
  up.apiRequest = async () => {
    up.authorizeCalls += 1;
    if (authorizeDelayMs) await wait(authorizeDelayMs);
    return { status: 'success', data: { authorized_redirect_uri: target.url } };
  };
  t.after(() => {
    up.stopWebSocket();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return up;
}

test('overlapping reconnects share one attempt and open one socket', async t => {
  const srv = await feedServer(t);
  const up = makeClient(t, srv, { authorizeDelayMs: 80 });
  up.wsWantedKeys = ['NSE_EQ|RELIANCE'];

  // the retry timer, the watchdog and a poll all asking for the feed while one attempt authorizes
  await Promise.all([
    up.connectWebSocketInternal(),
    up.connectWebSocketInternal(),
    up.startWebSocket(['RELIANCE'], () => {}),
  ]);
  assert.ok(await until(() => up.wsConnected));
  await wait(150);
  assert.strictEqual(up.authorizeCalls, 1, 'one authorize, one handshake');
  assert.strictEqual(srv.opened, 1);
  assert.strictEqual(srv.live(), 1);

  // a poll while the feed is open does nothing
  await up.startWebSocket(['RELIANCE'], () => {});
  await wait(100);
  assert.strictEqual(srv.opened, 1);
});

test('a socket replaced by a new one is closed, never left holding a connection', async t => {
  const srv = await feedServer(t);
  const up = makeClient(t, srv);
  up.wsWantedKeys = ['NSE_EQ|RELIANCE'];
  await up.connectWebSocketInternal();
  assert.ok(await until(() => up.wsConnected));
  const first = up.ws;

  await up.connectWebSocketInternal(); // e.g. a reconnect that did not stop the old socket first
  assert.ok(await until(() => srv.closed === 1));
  assert.notStrictEqual(up.ws, first);
  assert.ok(await until(() => up.wsConnected));
  assert.strictEqual(srv.live(), 1);
  assert.strictEqual(up.getStatus().wsConnected, true, "the old socket's close does not mark the feed down");
});

test('a refused handshake backs off (1, 2, 5, 10, then 15 min) and polls do not knock in between', async t => {
  const refuse = await refusingServer(t);
  const up = makeClient(t, refuse);
  up.wsWantedKeys = ['NSE_EQ|RELIANCE'];

  const t0 = Date.now();
  await up.connectWebSocketInternal();
  assert.ok(await until(() => up.getStatus().wsRetryAt));
  let st = up.getStatus();
  assert.strictEqual(st.wsRefusals, 1);
  assert.strictEqual(st.wsError, 'Upstox refused the live feed (HTTP 403)');
  assert.ok(st.wsRetryAt - t0 >= 60000 && st.wsRetryAt - t0 < 62000, `${st.wsRetryAt - t0} ms`);

  // every poll calls startWebSocket while the feed is down: it waits for the timer
  await up.startWebSocket(['RELIANCE'], () => {});
  await up.startWebSocket(['RELIANCE'], () => {});
  await wait(100);
  assert.strictEqual(refuse.tries, 1, 'no handshake until the retry is due');
  assert.strictEqual(up.authorizeCalls, 1);

  // the timer's attempt is refused again: 2 min, and so on up to 15 min
  const expected = [120, 300, 600, 900, 900];
  for (const sec of expected) {
    clearTimeout(up.wsReconnectTimer); // stand in for the timer firing now
    up.wsReconnectTimer = null;
    const before = up.getStatus().wsRefusals;
    const t1 = Date.now();
    await up.connectWebSocketInternal();
    assert.ok(await until(() => up.getStatus().wsRefusals === before + 1 && up.getStatus().wsRetryAt));
    st = up.getStatus();
    assert.ok(Math.abs(st.wsRetryAt - t1 - sec * 1000) < 2000, `expected ~${sec}s, got ${(st.wsRetryAt - t1) / 1000}s`);
  }
  assert.strictEqual(refuse.tries, 1 + expected.length);
});

test('the feed opening again clears the refusals; a new token skips the wait', async t => {
  const refuse = await refusingServer(t);
  const srv = await feedServer(t);
  const target = { url: refuse.url };
  const up = makeClient(t, target);
  up.wsWantedKeys = ['NSE_EQ|RELIANCE'];
  await up.connectWebSocketInternal();
  assert.ok(await until(() => up.getStatus().wsRetryAt));
  assert.ok(up.wsReconnectTimer, 'waiting to retry');

  // a new token saved in Settings: no 1-minute wait
  target.url = srv.url;
  up.resetFeedForNewToken();
  assert.strictEqual(up.wsReconnectTimer, null);
  await up.startWebSocket(['RELIANCE'], () => {});
  assert.ok(await until(() => up.wsConnected));
  const st = up.getStatus();
  assert.strictEqual(st.wsRefusals, 0);
  assert.strictEqual(st.wsRetryAt, null);
  assert.strictEqual(st.wsError, null);
  assert.strictEqual(srv.live(), 1);
});

test('stopping while an attempt is still authorizing opens nothing', async t => {
  const srv = await feedServer(t);
  const up = makeClient(t, srv, { authorizeDelayMs: 100 });
  up.wsWantedKeys = ['NSE_EQ|RELIANCE'];
  const pending = up.connectWebSocketInternal();
  await wait(20);
  up.stopWebSocket(); // shutdown, disconnect or provider switch mid-attempt
  await pending;
  await wait(150);
  assert.strictEqual(up.ws, null);
  assert.strictEqual(srv.opened, 0);
  assert.strictEqual(up.wsReconnectTimer, null);
});
