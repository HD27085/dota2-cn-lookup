// Optional: node browser.test.mjs (Node 22.4+). Set DOTA_TEST_CHROME to a local Chromium executable if needed.
// No npm dependencies, external game data, existing browser profiles or live application servers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makeServer } from './dota.mjs';

const executable = process.env.DOTA_TEST_CHROME || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(path => existsSync(path));

function upstream(queries) {
  const heroes = [[2, 'axe', '斧王', 'Axe'], [17, 'storm_spirit', '风暴之灵', 'Storm Spirit']]
    .map(([id, slug, name_loc, name_english_loc]) => ({ id, name: `npc_dota_hero_${slug}`, name_loc, name_english_loc }));
  return async input => {
    const url = new URL(input);
    switch (url.pathname.split('/').at(-1)) {
      case 'herolist': return Response.json({ result: { data: { heroes } } });
      case 'patchnoteslist': return Response.json({ patches: [{ patch_number: '7.42', patch_timestamp: 100000 }] });
      case 'herodata': return Response.json({ result: { data: { heroes: [{ abilities: [] }] } } });
      case 'itemlist': return Response.json({ result: { data: { itemabilities: [{ name: 'item_blink', name_loc: '闪烁匕首' }] } } });
      case 'explorer': {
        const sql = url.searchParams.get('sql');
        if (sql.includes('AS radiant_wins')) {
          queries.push(sql);
          return Response.json({ rows: [{ matches: 100, radiant_wins: queries.length === 1 ? 61 : 53 }] });
        }
        if (sql.includes('floor(avg_rank_tier')) return Response.json({ rows: [{ rank: 4, picks: 100, wins: sql.includes('17=ANY') ? 57 : 48 }] });
        if (sql.includes('WITH ORDINALITY')) return Response.json({ rows: [{ hero_id: 2, picks: 100, wins: 48 }] });
        if (sql.includes('FROM matches m') || sql.startsWith('SELECT match_id')) return Response.json({ rows: [] });
        break;
      }
    }
    if (url.hostname === 'api.steampowered.com') return Response.json({ appnews: { newsitems: [] } });
    throw new Error(`Unexpected upstream: ${url.pathname}`);
  };
}

// Runs in the actual page, not in a simulated DOM. Wait for observable states, not fixed rendering delays.
async function exercise() {
  const get = selector => document.querySelector(selector);
  async function wait(selector, text = '') {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const node = get(selector);
      if (node?.getClientRects().length && !node.disabled && node.textContent.includes(text)) return node;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error(`Timed out: ${selector} ${text}; actual: ${get(selector)?.textContent.slice(0, 180)}`);
  }
  async function click(selector, text) { (await wait(selector, text)).click(); }
  async function fill(selector, value) {
    const input = await wait(selector);
    input.focus();
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  await wait('#quick-heroes button');
  for (const [query, hero, rate] of [['蓝猫', '风暴之灵', '57%'], ['Axe', '斧王', '48%']]) {
    await fill('#search-query', query);
    await click('#hero-suggestions [role=option]', hero);
    await wait('#hero-title', hero);
    await wait('#hero-ranks', rate);
    await wait('#hero-ranks .sample-summary', '全补丁公开样本');
    await wait('#hero-ranks .sample-summary', '冠绝 · 个人勋章抽样');
    await wait('#purchase-sample', '有效购买日志 0 场');
  }
  await click('#nav-board');
  await wait('#rank-results', '斧王');
  await click('#nav-lineup');
  for (const [side, name] of [['radiant', '斧王'], ['dire', '风暴之灵']]) {
    await fill('#lineup-pool-search', name);
    await click('#lineup-pool-list button');
    await click(`#lineup-${side} .lineup-slot-button`);
    await wait(`#lineup-${side} .lineup-slot-button`, name);
  }
  await click('#lineup-submit');
  await wait('#lineup-results .is-radiant .lineup-rate', '61%');
  await click('#refresh-button');
  await wait('#refresh-status', '已刷新当前页面数据');
  await wait('#lineup-results .is-radiant .lineup-rate', '53%');
  await click('#lineup-swap');
  await wait('#lineup-results', '尚未查询');
  await click('#lineup-submit');
  await wait('#lineup-results .is-radiant .lineup-result-heroes', '风暴之灵');
  await click('#lineup-clear');
  await wait('#lineup-results', '至少选择一位英雄');
  await click('#runtime summary');
  await wait('#runtime-data', '缓存命中率');
  await click('#runtime-reload');
  await wait('#runtime-status', '本次启动以来');
  await click('#runtime summary');
  return get('#lineup-submit').disabled;
}

// Connect only to the new headless process via its private profile's ephemeral loopback port.
async function connect(profile, child, localFetch) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null || child.signalCode) throw new Error(`Browser exited: ${child.exitCode ?? child.signalCode}`);
    const port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split(/\s/)[0];
    if (port) {
      const targets = await localFetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) }).then(r => r.json());
      const tab = targets.find(t => t.type === 'page' && t.url === 'about:blank');
      if (tab) {
        const ws = new WebSocket(tab.webSocketDebuggerUrl);
        await once(ws, 'open', { signal: AbortSignal.timeout(3000) });
        return ws;
      }
    }
    await delay(100);
  }
  throw new Error('Headless Chromium did not create a test tab');
}

function command(ws, id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout: ${method}`)), 15000);
    function onMessage({ data }) {
      const msg = JSON.parse(data);
      if (msg.id !== id) return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      if (msg.error || msg.result.exceptionDetails) reject(new Error(msg.error?.message ?? msg.result.exceptionDetails.exception?.description));
      else resolve(msg.result);
    }
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

test('真实浏览器离线验证：别名搜索、英雄切换、榜单、阵容、刷新与换边', async t => {
  assert.ok(executable, 'Set DOTA_TEST_CHROME to an installed Chromium executable');
  const localFetch = globalThis.fetch;
  const queries = [];
  t.mock.method(globalThis, 'fetch', upstream(queries));
  const server = makeServer({ refreshCooldownMs: 0 });
  server.prependListener('request', (_, res) => res.setHeader('Content-Security-Policy', "connect-src 'self'; img-src 'self' data:; font-src 'self'"));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${server.address().port}/`;
  const root = resolve(tmpdir());
  const profile = await mkdtemp(join(root, 'dota2-browser-'));
  const child = spawn(executable, ['--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync',
    '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'],
    { stdio: 'ignore', windowsHide: true });
  let ws;
  try {
    await once(child, 'spawn');
    ws = await connect(profile, child, localFetch);
    await command(ws, 1, 'Page.enable');
    const loaded = new Promise(resolve => ws.addEventListener('message', e => {
      if (JSON.parse(e.data).method === 'Page.loadEventFired') resolve();
    }));
    await command(ws, 2, 'Page.navigate', { url });
    await Promise.race([loaded, delay(8000, null, { ref: false }).then(() => { throw new Error('Page did not load'); })]);
    const response = await command(ws, 3, 'Runtime.evaluate', { expression: `(${exercise})()`, awaitPromise: true, returnByValue: true });
    assert.equal(response.result.value, true);
    assert.equal(queries.length, 3);
    for (const sql of queries.slice(0, 2)) assert.match(sql, /2=ANY\(radiant_team\).*17=ANY\(dire_team\)/);
    assert.match(queries[2], /17=ANY\(radiant_team\).*2=ANY\(dire_team\)/);
  } finally {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ id: 4, method: 'Browser.close' }));
      ws.close();
    }
    if (child.pid && child.exitCode === null && !child.signalCode) {
      await once(child, 'exit', { signal: AbortSignal.timeout(3000) }).catch(() => child.kill());
    }
    assert.equal(dirname(resolve(profile)), root);
    assert.match(basename(profile), /^dota2-browser-[a-zA-Z0-9]{6}$/);
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
});
