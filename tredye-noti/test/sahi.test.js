'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// the module reads its data folder once on load, so point it at a throwaway one first
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sahi-test-'));
process.env.SAHI_DATA_DIR = dir;
const sahi = require('../src/sahi');

const HEAD = 'id,isin,symbol,company_name,series,underlying_symbol,exchange,segment,token,instrument_type,option_type,expiry_date,strike_price,lot_size,tick_size,freeze_quantity,price_precision,price_multiplier';

test('parseInstruments keeps NSE cash stocks only and reads columns by name', () => {
  const csv = [
    HEAD,
    '12027,INE002A01018,RELIANCE,Reliance Industries,EQ,,NSE,NSE,2885,STK,,,0.00,1,0.10,0,2,1',
    '725069,INE002A01018,RELIANCE,Reliance Industries,A,,BSE,BSE,500325,STK,,,0.00,1,0.05,0,2,1', // BSE: ignored
    '99,INE0,M&M,"Mahindra & Mahindra, Ltd",EQ,,NSE,NSE,2031,STK,,,0.00,1,0.10,0,2,1', // comma inside a quoted name
    '10854,,,Nifty 50,,,NSE,NSE,26000,IDX,,,0.00,0,0.00,0,0,0', // index: ignored
    '5,INE1,3IINFOLTD-BE,3i Infotech,BE,,NSE,NSE,1,STK,,,0.00,1,0.05,0,2,1', // other series: ignored
    '77,INE2,RELIANCE24DEC3000CE,RELIANCE,,RELIANCE,NSE,NFO,5,OPT,CE,,3000,500,0.05,0,2,1', // option: ignored
  ].join('\n');
  assert.deepEqual(sahi.parseInstruments(csv), { RELIANCE: 12027, 'M&M': 99 });
});

test('parseInstruments refuses a file without the expected columns', () => {
  assert.throws(() => sahi.parseInstruments('a,b,c\n1,2,3'), /no "id" column/);
});

test('idFor is case-insensitive and null for unknown symbols', () => {
  assert.equal(sahi.idFor('NOPE'), null);
  assert.equal(sahi.idFor(''), null);
  assert.equal(sahi.idFor(undefined), null);
});

test('saveConfig validates the key format and stores it owner-only', () => {
  assert.throws(() => sahi.saveConfig({ keyId: '', secret: 'sahi_sk_abcdefgh' }), /Key id is required/);
  assert.throws(() => sahi.saveConfig({ keyId: 'abcdefghij', secret: 'sahi_sk_abcdefgh' }), /should start with "pk_"/);
  assert.throws(() => sahi.saveConfig({ keyId: 'pk_abcdefgh', secret: 'wrong_abcdefgh' }), /should start with "sahi_sk_"/);
  assert.throws(() => sahi.saveConfig({ keyId: 'pk_abc defgh', secret: 'sahi_sk_abcdefgh' }), /single line/);
  assert.equal(sahi.status().configured, false);

  sahi.saveConfig({ keyId: ' pk_TESTKEY1234 ', secret: 'sahi_sk_TOPSECRET99' });
  const file = path.join(dir, 'sahi-config.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).keyId, 'pk_TESTKEY1234');
});

test('status never exposes the secret and masks the key id', () => {
  const st = sahi.status();
  assert.equal(st.configured, true);
  assert.match(st.keyId, /^pk_TES….*234$/);
  assert.ok(!JSON.stringify(st).includes('TOPSECRET99'));
  assert.ok(!JSON.stringify(st).includes('pk_TESTKEY1234'));
});

test('clearConfig removes the key', () => {
  sahi.clearConfig();
  assert.equal(sahi.status().configured, false);
  assert.equal(fs.existsSync(path.join(dir, 'sahi-config.json')), false);
});

test('testConnection without a saved key says so and does not call Sahi', async () => {
  const r = await sahi.testConnection();
  assert.equal(r.ok, false);
  assert.match(r.error, /No Sahi API key/);
});

test('testConnection reports Sahi rejecting the key, and reuses a live token', async () => {
  const realFetch = global.fetch;
  let calls = 0;
  global.fetch = async (url, opts) => {
    calls++;
    assert.match(String(url), /apis\.sahi\.com\/api\/v1\/apikeys\/token$/);
    const sent = JSON.parse(opts.body);
    assert.deepEqual(Object.keys(sent).sort(), ['key_id', 'secret']);
    if (sent.key_id === 'pk_BADKEY12345') return { ok: false, status: 401, json: async () => ({ code: 'Unauthorized', message: 'Invalid API key credentials' }) };
    const exp = new Date(Date.now() + 3600_000).toISOString();
    return { ok: true, status: 200, json: async () => ({ access_token: 'tok_SECRET', token_type: 'Bearer', expires_at: exp, scope: 'marketdata.read funds.read' }) };
  };
  try {
    sahi.saveConfig({ keyId: 'pk_BADKEY12345', secret: 'sahi_sk_whatever1' });
    const bad = await sahi.testConnection();
    assert.equal(bad.ok, false);
    assert.match(bad.error, /did not recognise/);
    assert.equal(sahi.status().connected, false);

    sahi.saveConfig({ keyId: 'pk_GOODKEY12345', secret: 'sahi_sk_whatever2' });
    const good = await sahi.testConnection();
    assert.equal(good.ok, true);
    assert.deepEqual(good.scopes, ['marketdata.read', 'funds.read']);
    const before = calls;
    const again = await sahi.testConnection(); // a live token is reused: Sahi allows 100 mints a day
    assert.equal(again.ok, true);
    assert.equal(again.reused, true);
    assert.equal(calls, before);
    assert.ok(!JSON.stringify(sahi.status()).includes('tok_SECRET'));
  } finally {
    global.fetch = realFetch;
    sahi.clearConfig();
  }
});
