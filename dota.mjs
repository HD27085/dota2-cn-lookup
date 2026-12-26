import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { stdout } from 'node:process';
import { pathToFileURL } from 'node:url';
import { CDN, D2PT, VALVE, clearMetadataCaches, findHeroes, getHeroes, getPatch, runtimeStats, withQuery } from './sources.mjs';
import { RANKS, clearStatsCaches, getBuilds, getHeroRanks, getLineupStats, getRankBoard } from './stats.mjs';
import { createUpdater } from './updater.mjs';

const inputLimit = 80;
const clean = value => String(value ?? '').trim();
export const localHost = '127.0.0.1';

class LookupError extends Error {
  constructor(message, status = 400, suggestions = []) {
    super(message);
    this.status = status;
    this.suggestions = suggestions;
  }
}

export function resolveHero(heroes, value) {
  const text = clean(value);
  if (!text || text.length > inputLimit) throw new LookupError('请输入 1–80 个字符的英雄名称');
  const { exact, suggestions } = findHeroes(heroes, text);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new LookupError('这个名称对应多个英雄，请选定一位', 409, exact);
  if (suggestions.length === 1) return suggestions[0];
  if (suggestions.length) throw new LookupError('找到多个可能的英雄，请选定一位', 409, suggestions);
  throw new LookupError(`没有找到英雄「${text}」，可试试中文全名、英文名或常用外号`, 404);
}

function links(hero) {
  const name = encodeURIComponent(hero.en).replace(/%20/g, '+');
  const officialName = encodeURIComponent(hero.en.toLowerCase().replace(/\s+/g, ''));
  const proUrl = `${D2PT}/hero/${name}`;
  return { ...hero, image: `${CDN}/heroes/${hero.slug}.png`,
    officialUrl: `${VALVE}/hero/${officialName}?l=schinese`, proUrl, proBuildsUrl: `${proUrl}?section=builds` };
}

async function catalog() {
  const [heroes, patch] = await Promise.all([getHeroes(), getPatch()]);
  return { heroes, patch };
}

async function lookup(query, data) {
  const hero = resolveHero(data?.heroes ?? await getHeroes(), query);
  const patch = data?.patch ?? await getPatch();
  const [ranks, builds] = await Promise.all([getHeroRanks(patch, hero), getBuilds(patch, hero)]);
  return { hero: links(hero), patch, ranks, builds };
}

function parseRank(value) {
  const text = clean(value);
  const rank = /^[1-8]$/.test(text) ? Number(text) : RANKS.indexOf(text) + 1;
  if (!rank) throw new LookupError(`请选择 1–8 或一个段位名称（${RANKS.join(' / ')}）`);
  return rank;
}

async function board(value) {
  const rank = parseRank(value);
  const { patch, heroes } = await catalog();
  return getRankBoard(patch, rank, heroes);
}

function parseLineup(radiantValue, direValue, rankValue, scope, positions) {
  if (positions != null) throw new LookupError('按位置试用版已移除，请使用公开排位或职业赛事');
  if (scope != null && scope !== 'pro') throw new LookupError('阵容范围可留空查公开排位，或使用 scope=pro 查职业赛事');
  function team(value, name) {
    const text = clean(value);
    if (!text) return [];
    if (text.length > 80) throw new LookupError(`${name}最多可选 5 位英雄`);
    const ids = text.split(',').map(clean);
    if (ids.length > 5) throw new LookupError(`${name}最多可选 5 位英雄`);
    if (ids.some(id => !/^[1-9]\d{0,5}$/.test(id))) throw new LookupError(`${name}的英雄 ID 无效`);
    return ids.map(Number);
  }
  const radiant = team(radiantValue, '天辉');
  const dire = team(direValue, '夜魇');
  const all = [...radiant, ...dire];
  if (!all.length) throw new LookupError('请至少选择一位英雄');
  if (new Set(all).size !== all.length) throw new LookupError('同一个英雄只能占一个槽位');
  const text = clean(rankValue);
  if (scope === 'pro' && text) throw new LookupError('职业赛事不按排位勋章筛选');
  if (text && !/^[1-7]$/.test(text)) throw new LookupError('阵容段位可留空，或选择 1–7 的对局平均勋章');
  return { radiant, dire, rank: text ? Number(text) : null, scope };
}

function getUnique(params, name) {
  const values = params.getAll(name);
  if (values.length > 1) throw new LookupError(`查询参数 ${name} 不能重复`);
  return values[0] ?? null;
}

async function lineup(selection, data) {
  const heroes = data?.heroes ?? await getHeroes();
  const known = new Set(heroes.map(hero => hero.id));
  const unknown = [...selection.radiant, ...selection.dire].find(id => id !== null && !known.has(id));
  if (unknown !== undefined) throw new LookupError(`当前英雄目录中没有 ID ${unknown}`);
  return getLineupStats(data?.patch ?? await getPatch(), selection);
}

function refreshSelection(query, rank, radiant, dire, scope, positions) {
  if (radiant != null || dire != null || scope != null || positions != null) {
    if (query != null) throw new LookupError('一次只能刷新一个英雄、段位榜或阵容');
    return { lineup: parseLineup(radiant, dire, rank, scope, positions) };
  }
  if (query != null && rank != null) throw new LookupError('一次只能刷新一个英雄、段位榜或阵容');
  if (query != null) {
    const q = clean(query);
    if (!q || q.length > inputLimit) throw new LookupError('请输入 1–80 个字符的英雄名称');
    return { q };
  }
  return rank != null ? { rank: parseRank(rank) } : {};
}

async function refreshData(selection) {
  // Reload metadata first, then query the selected screen using that same patch snapshot.
  clearMetadataCaches();
  clearStatsCaches();
  const data = await catalog();
  const result = { ...data };
  if (selection.q) {
    result.lookup = await lookup(selection.q, data);
    if (result.lookup.ranks.error && result.lookup.builds.unavailable) {
      throw new LookupError('未能刷新比赛数据：OpenDota 暂不可用或请求受限，请稍后重试。', 502);
    }
  } else if (selection.lineup) {
    result.lineup = await lineup(selection.lineup, data);
  } else if (selection.rank) {
    result.board = await getRankBoard(data.patch, selection.rank, data.heroes);
  }
  return { ...result, refreshedAt: new Date().toISOString() };
}

const assetEntries = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/theme.js', ['theme.js', 'text/javascript; charset=utf-8']],
  ...['images', 'update', 'metrics', 'hero-panels'].map(name => [`/frontend/${name}.js`, [`frontend/${name}.js`, 'text/javascript; charset=utf-8']]),
]);
let assetsPromise;
const assetTag = bytes => `"${createHash('sha256').update(bytes).digest('base64url').slice(0, 22)}"`;
function getAssets() {
  assetsPromise ??= Promise.all([...new Set([...assetEntries.values()].map(([name]) => name))].map(async name => {
    const raw = await readFile(new URL(name, import.meta.url));
    const gzip = gzipSync(raw);
    return [name, { raw, gzip, rawEtag: assetTag(raw), gzipEtag: assetTag(gzip) }];
  })).then(entries => new Map(entries)).catch(error => { assetsPromise = undefined; throw error; });
  return assetsPromise;
}
export const acceptAssetEncoding = (header = '') => String(header).split(',').some(part => {
  const [name, ...params] = part.trim().split(';').map(value => value.trim());
  return name.toLowerCase() === 'gzip' && !params.some(value => /^q=0(?:\.0*)?$/i.test(value));
});
const etagMatches = (header = '', tag) => header.split(',').some(value => { const trimmed = value.trim(); return trimmed === '*' || trimmed.replace(/^W\//, '') === tag; });

// One GET owns one subscription. A coalesced refresh lives until its last client leaves.
function watchQuery(res, task, load) {
  task.clients++;
  const close = () => {
    if (--task.clients === 0 && !res.writableFinished) task.controller.abort();
  };
  res.once('close', close);
  task.promise ??= withQuery(task.controller.signal, load);
  return task.promise;
}

export function makeServer({ refreshCooldownMs = 6000, updater = createUpdater() } = {}) {
  let runningRefresh;
  let nextRefreshAt = 0;
  return createServer(async (req, res) => {
    const query = load => watchQuery(res, { clients: 0, controller: new AbortController() }, load);
    const json = (value, status = 200) => {
      if (res.destroyed) return;
      const raw = Buffer.from(JSON.stringify(value));
      const compress = raw.length >= 1024 && acceptAssetEncoding(req.headers['accept-encoding']);
      const body = compress ? gzipSync(raw) : raw;
      const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Length': String(body.length), ...(compress ? { 'Content-Encoding': 'gzip' } : {}),
        ...(raw.length >= 1024 ? { Vary: 'Accept-Encoding' } : {}) };
      res.writeHead(status, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    // Do not expose local endpoints through requests addressed to arbitrary hostnames.
    const host = req.headers.host || '';
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host)) return json({ error: '本工具仅接受本机请求' }, 403);
    try {
      const url = new URL(req.url, `http://${localHost}`);
      if (url.pathname === '/api/update/status') {
        if (req.method === 'GET') return json(updater.status());
        res.setHeader('Allow', 'GET');
        return json({ error: '更新状态接口仅支持 GET 请求' }, 405);
      }
      if (url.pathname === '/api/update/check' || url.pathname === '/api/update/install') {
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return json({ error: '此更新接口仅支持 POST 请求' }, 405);
        }
        const { origin, 'sec-fetch-site': site, 'x-dota2-update': marker } = req.headers;
        if (origin !== `http://${host}` || (site && site !== 'same-origin') || marker !== '1') {
          return json({ error: '软件更新只接受本机网页发出的同源请求' }, 403);
        }
        if (url.pathname.endsWith('/check')) return json(await updater.check());
        return json(updater.begin(getUnique(url.searchParams, 'version')), 202);
      }
      if (url.pathname === '/api/refresh') {
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return json({ error: '刷新接口仅支持 POST 请求' }, 405);
        }
        const origin = req.headers.origin;
        const fetchSite = req.headers['sec-fetch-site'];
        if ((origin !== undefined && origin !== `http://${host}`) || (fetchSite && !['same-origin', 'none'].includes(fetchSite))) {
          return json({ error: '刷新只接受本机同源请求' }, 403);
        }
        const params = url.searchParams;
        const selection = refreshSelection(...['q', 'rank', 'radiant', 'dire', 'scope', 'positions'].map(name => getUnique(params, name)));
        const key = JSON.stringify(selection);
        if (runningRefresh && !runningRefresh.controller.signal.aborted) {
          if (runningRefresh.key !== key) return json({ error: '另一项刷新还在进行，请稍后再试' }, 409);
          return json(await watchQuery(res, runningRefresh));
        }
        const wait = nextRefreshAt - Date.now();
        if (wait > 0) {
          res.setHeader('Retry-After', Math.ceil(wait / 1000));
          return json({ error: '刷新过于频繁，请几秒后重试' }, 429);
        }
        nextRefreshAt = Date.now() + refreshCooldownMs;
        const refresh = { key, clients: 0, controller: new AbortController() };
        runningRefresh = refresh;
        try {
          return json(await watchQuery(res, refresh, () => refreshData(selection)));
        } finally {
          if (runningRefresh === refresh) runningRefresh = undefined;
        }
      }
      if (req.method !== 'GET' && !(req.method === 'HEAD' && assetEntries.has(url.pathname))) {
        res.setHeader('Allow', 'GET');
        return json({ error: '此接口仅支持 GET 请求' }, 405);
      }
      if (url.pathname === '/api/runtime') return json(runtimeStats());
      if (url.pathname === '/api/catalog') return json(await query(catalog));
      if (url.pathname === '/api/lookup') return json(await query(() => lookup(url.searchParams.get('q'))));
      if (url.pathname === '/api/rank') return json(await query(() => board(url.searchParams.get('rank'))));
      if (url.pathname === '/api/lineup') {
        const selection = parseLineup(...['radiant', 'dire', 'rank', 'scope', 'positions'].map(name => getUnique(url.searchParams, name)));
        return json(await query(() => lineup(selection)));
      }
      if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
      const asset = assetEntries.get(url.pathname);
      if (!asset) return json({ error: '页面不存在' }, 404);
      const [name, mime] = asset;
      if (!['GET', 'HEAD'].includes(req.method)) { res.setHeader('Allow', 'GET, HEAD'); return json({ error: '此资源仅支持 GET 或 HEAD 请求' }, 405); }
      const { raw, gzip, rawEtag, gzipEtag } = (await getAssets()).get(name);
      const gzipped = acceptAssetEncoding(req.headers['accept-encoding']) && raw.length >= 1024;
      const etag = gzipped ? gzipEtag : rawEtag;
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('ETag', etag);
      res.setHeader('Vary', 'Accept-Encoding');
      if (etagMatches(req.headers['if-none-match'], etag)) { res.writeHead(304); return res.end(); }
      let body = raw;
      if (gzipped) { body = gzip; res.setHeader('Content-Encoding', 'gzip'); }
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Length', String(body.length));
      res.writeHead(200);
      return res.end(req.method === 'HEAD' ? undefined : body);
    } catch (error) {
      return json({ error: error.message, suggestions: error.suggestions || [] }, error.status || 502);
    }
  });
}

function printTable(rows) {
  console.table(rows);
}
const number = n => n == null ? '—' : n.toLocaleString('zh-CN');
const percent = n => n == null ? '—' : `${n.toFixed(1)}%`;
const formatTime = secs => `${secs < 0 ? '-' : ''}${Math.floor(Math.abs(secs) / 60)}:${String(Math.abs(secs) % 60).padStart(2, '0')}`;

function printLookup({ hero, patch, ranks, builds }) {
  console.log(`${hero.zh} · ${hero.en} · 补丁 ${patch.name}${patch.conservative ? '（仅统计补丁日期一天之后的对局）' : ''}`);
  console.log(`官网：${hero.officialUrl}\nD2PT：${hero.proUrl}`);
  console.log(`\n【段位胜率】${ranks.note}`);
  printTable(ranks.rows.map(r => ({ 段位: r.label, 胜率: percent(r.rate), 胜场: number(r.wins), 样本: number(r.picks) })));
  console.log(`\n【构筑】${builds.note}`);
  if (builds.error) console.log(builds.error);
  if (builds.skills.length) printTable(builds.skills.map(r => ({ 加点次序: r.point, 样本: r.total,
    常见选择: r.choices.slice(0, 4).map(c => `${c.name} ${percent(c.rate)}`).join(' / ') })));
  if (builds.routes.length) for (const route of builds.routes) console.log(`前 10 次路线 ${percent(route.rate)}（${route.count} 场）：${route.skills.map(s => s.name).join(' → ')}`);
  const plans = builds.equipmentPlans;
  console.log(`\n【核心装备 / 情境装备 · ${plans.sample} 场】${plans.note}`);
  if (plans.core) console.log(`核心路线 ${percent(plans.core.rate)}（${plans.core.count}/${plans.core.sample} 场）：${plans.core.steps.map(s => `${s.name} ${formatTime(s.median)}`).join(' → ')}`);
  else console.log('暂无核心路线');
  if (plans.situational.length) printTable(plans.situational.map(item => ({ 装备: item.name, 购入率: percent(item.rate), 场次: item.count, 首购中位: formatTime(item.median) })));
  for (const node of builds.items) {
    const when = node.label.includes(':') ? `${node.label} 前` : node.label;
    console.log(`\n【${when}装备 · ${node.total} 场】`);
    if (node.items.length) printTable(node.items.slice(0, 14).map(item => ({ 装备: item.name, 购入率: percent(item.rate), 场次: item.count, 首购中位: formatTime(item.median) })));
    else console.log('暂无有效数据');
    if (node.items.length > 14) console.log(`另有 ${node.items.length - 14} 件装备，使用 --json 查看全部。`);
  }
}

function printBoard(data) {
  console.log(`${data.patch.name} · ${data.label}\n${data.note}`);
  printTable(data.rows.map(r => ({ 英雄: r.hero.zh, 胜率: percent(r.rate), 胜场: number(r.wins), 样本: number(r.picks) })));
}

export function browserCommand(url, platform = process.platform, env = process.env) {
  if (platform === 'win32') return {
    program: env.SystemRoot ? `${env.SystemRoot}\\System32\\rundll32.exe` : 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', url],
  };
  return platform === 'darwin' ? { program: 'open', args: [url] } : { program: 'xdg-open', args: [url] };
}

function openDefaultBrowser(url) {
  // `url` is built from the loopback address and the port actually bound by the server.
  // Do not pass it through a `cmd start` command line: Windows may parse the
  // first quoted argument as a window title and print an "Access is denied" error.
  const { program, args } = browserCommand(url);
  const warning = () => console.warn(`无法自动打开浏览器，请手动访问 ${url}`);
  const child = spawn(program, args, { stdio: 'ignore', windowsHide: true });
  child.once('error', warning);
  child.once('exit', code => { if (code !== 0) warning(); });
  child.unref();
}

export function serveLocal({ port, autoOpen = false, openPage = openDefaultBrowser, terminal = process, installUpdate = null, rollback = false }) {
  const updater = createUpdater({ rollback,
    install: installUpdate && ((release, download) => installUpdate(release, download, server.address().port)),
    onRestart: () => { setTimeout(stop, 500); },
  });
  const server = makeServer({ updater });
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  if (process.platform === 'win32') signals.push('SIGBREAK');
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    server.close(() => terminal.exit(0));
    // Also drop active requests, which may be waiting on an upstream service.
    server.closeAllConnections();
  }
  function removeHandlers() {
    for (const signal of signals) terminal.removeListener(signal, stop);
  }
  for (const signal of signals) terminal.on(signal, stop);
  server.once('close', removeHandlers);
  server.once('error', error => {
    removeHandlers();
    console.error(`启动失败：${error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用` : error.message}`);
    terminal.exitCode = 1;
  });
  return server.listen(port, localHost, () => {
    const url = `http://${localHost}:${server.address().port}`;
    console.log(`Dota 2 中文查询工具：${url} （关闭终端或按 Ctrl+C 停止）`);
    if (autoOpen) openPage(url);
  });
}

export async function main(args, { installUpdate = null, rollback = false } = {}) {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log('Dota 2 中文查询工具 | Node.js 22+\n  node dota.mjs --serve              启动本机网页（127.0.0.1:3032）\n  node dota.mjs --serve --open       服务就绪后自动打开浏览器\n  node dota.mjs 蓝猫                 查英雄\n  node dota.mjs --rank 传奇          查段位榜\n  node dota.mjs --refresh [蓝猫]     单次检查最新版本，可立即查询指定英雄\n  node dota.mjs --refresh --rank 4   单次检查版本并重新查询段位榜\n  查询与刷新可加 --json 输出结构化数据');
    return;
  }
  if (args[0] === '--serve') {
    const port = Number(process.env.PORT || 3032);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new LookupError('请用 PORT 环境变量设置 1024–65535 内的端口');
    if (args.length > 2 || (args.length === 2 && args[1] !== '--open')) throw new LookupError('启动用法：node dota.mjs --serve [--open]');
    serveLocal({ port, autoOpen: args[1] === '--open', installUpdate, rollback });
    return;
  }
  const asJson = args.includes('--json');
  const words = args.filter(arg => arg !== '--json');
  if (words[0] === '--refresh') {
    const scope = words.slice(1);
    const byRank = scope[0] === '--rank';
    if ((byRank ? scope.slice(1) : scope).some(arg => arg.startsWith('--'))) throw new LookupError('未知选项，请用 --help 查看用法');
    const data = await refreshData(byRank ? refreshSelection(null, scope.slice(1).join(' ')) : refreshSelection(scope.join(' ') || null, null));
    if (asJson) stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    else {
      console.log(`补丁已检查：${data.patch.name} · 官方英雄目录 ${data.heroes.length} 位 · ${data.refreshedAt}`);
      if (data.lookup) printLookup(data.lookup);
      if (data.board) printBoard(data.board);
    }
  } else if (words[0] === '--rank') {
    const data = await board(words.slice(1).join(' '));
    if (asJson) stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    else printBoard(data);
  } else {
    if (words.some(arg => arg.startsWith('--'))) throw new LookupError('未知选项，请用 --help 查看用法');
    const data = await lookup(words.join(' '));
    if (asJson) stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    else printLookup(data);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  if (error.suggestions?.length) console.error(`候选：${error.suggestions.map(h => `${h.zh} (${h.en})`).join('、')}`);
  process.exitCode = 1;
});
