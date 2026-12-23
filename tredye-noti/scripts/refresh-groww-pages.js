'use strict';
/**
 * Rebuilds src/market/groww-pages.json: NSE symbol -> the name Groww uses in its page addresses, so that
 *   https://groww.in/stocks/<name>    is the stock's page (price, chart, Buy / Sell)
 *   https://groww.in/options/<name>   is its option chain
 * Groww's public search returns that name for each stock (one request every 250 ms).
 * Run it again when stocks are added to F&O:   node scripts/refresh-groww-pages.js
 */
const fs = require('node:fs');
const path = require('node:path');

const OUT = path.join(__dirname, '..', 'src', 'market', 'groww-pages.json');
const fno = require('../src/market/fno-sectors.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// the symbols to look up: the built-in F&O list plus any extra ones passed on the command line or found in the broker's cached list
const symbols = new Set(Object.keys(fno));
for (const f of ['data/angel-instruments-map.json', 'data/zerodha-instruments-map.json']) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'));
    for (const s of Object.keys(m.futures || {})) symbols.add(s.toUpperCase());
  } catch { /* that broker's list is not saved here */ }
}
for (const s of process.argv.slice(2)) symbols.add(s.toUpperCase());
for (const s of [...symbols]) if (/NSETEST$/.test(s)) symbols.delete(s);          // the exchange's own test contracts

async function lookup(sym, query = sym) {
  const url = `https://groww.in/v1/api/search/v1/entity?app=false&entity_type=stocks&page=0&q=${encodeURIComponent(query)}&size=8`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const rows = (await res.json()).content || [];
  const hit = rows.find(r => String(r.nse_scrip_code || '').toUpperCase() === sym && r.search_id);
  return hit ? hit.search_id : null;
}

(async () => {
  const list = [...symbols].sort();
  console.log(`${list.length} symbols`);
  const pages = {};
  const missing = [];
  for (const [i, sym] of list.entries()) {
    try {
      // a very short symbol (LT) may not top the results: the company's name will
      const id = (await lookup(sym)) || (fno[sym] && fno[sym].name ? await lookup(sym, fno[sym].name) : null);
      if (id) pages[sym] = id; else missing.push(sym);
    } catch (err) {
      missing.push(`${sym} (${err.message})`);
    }
    if ((i + 1) % 50 === 0) console.log(`  ${i + 1}/${list.length}`);
    await sleep(250);
  }
  fs.writeFileSync(OUT, JSON.stringify(pages) + '\n');
  console.log(`saved ${Object.keys(pages).length} pages to ${path.relative(process.cwd(), OUT)}`);
  if (missing.length) console.log(`no Groww page found for: ${missing.join(', ')}`);
})().catch(err => { console.error('failed:', err.message); process.exit(1); });
