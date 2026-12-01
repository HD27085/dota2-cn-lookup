import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { resolveHero, makeServer, serveLocal, localHost } from './dota.mjs';
import { inferMatchPositions } from './positions.mjs';
import { chooseCutoff, clearMetadataCaches, latestPatch, findHeroes, memoize } from './sources.mjs';
import { abilityLabels, clearStatsCaches, immortalPlayers, isRankedDetail, itemStats, skillStats, rate } from './stats.mjs';

const heroes = [
  { id: 2, zh: '斧王', en: 'Axe', slug: 'axe', aliases: [] },
  { id: 17, zh: '风暴之灵', en: 'Storm Spirit', slug: 'storm_spirit', aliases: ['蓝猫'] },
  { id: 126, zh: '虚无之灵', en: 'Void Spirit', slug: 'void_spirit', aliases: ['紫猫'] },
];

test('匹配中文、别名、宽字符、空格、内部代号及唯一候选；分开处理歧义和空结果', () => {
  for (const name of ['斧王', '  ＡＸＥ ', '2', '斧']) assert.equal(resolveHero(heroes, name).id, 2);
  for (const name of ['蓝猫', 'Storm Spirit', 'storm_spirit']) assert.equal(resolveHero(heroes, name).id, 17);
  assert.deepEqual(findHeroes(heroes, '之灵').suggestions.map(h => h.id), [17, 126]);
  assert.throws(() => resolveHero(heroes, '猫'), e => e.status === 409 && e.suggestions.length === 2);
  assert.throws(() => resolveHero(heroes, '不存在'), e => e.status === 404);
  assert.throws(() => resolveHero(heroes, ''), e => e.status === 400);
});

test('补丁按已发布时间识别；公告不能匹配旧补丁或前缀相同的版本', () => {
  const patch = latestPatch({ patches: [
    { patch_number: '7.42a', patch_timestamp: 1795507200 },
    { patch_number: '7.42b', patch_timestamp: 1800000000 },
    { patch_number: '7.42', patch_timestamp: 1794988800 },
  ] }, 1796000000);
  assert.equal(patch.name, '7.42a');
  assert.equal(chooseCutoff(patch, [
    { title: '7.42a2 Gameplay Patch', date: 1795509000 },
    { title: '7.42a Gameplay Patch', date: 1795563544 },
  ], 1796000000).since, 1795563544);
  assert.equal(chooseCutoff(patch, [], 1796000000).since, 1795593600);
});

test('缓存合并并发，失败后能重试', async () => {
  let calls = 0;
  const get = memoize(async () => { if (++calls === 1) throw new Error('暂未可用'); return calls; }, 5000);
  await assert.rejects(get('x'));
  const a = get('x');
  const b = get('x');
  assert.equal(a, b);
  assert.deepEqual(await Promise.all([a, b]), [2, 2]);
});

test('手动清缓存后，过期请求失败不会误删重新读取的缓存', async () => {
  let rejectOld;
  let calls = 0;
  const load = memoize(() => ++calls === 1 ? new Promise((_, reject) => { rejectOld = reject; }) : 42, 5000);
  const old = load();
  const rejected = assert.rejects(old, /旧请求/);
  await Promise.resolve();
  load.clear();
  assert.equal(await load(), 42);
  rejectOld(new Error('旧请求'));
  await rejected;
  assert.equal(await load(), 42);
  assert.equal(calls, 2);
});

test('核心装备是实际同场购入的路线，情境策略保留购买分母及首购时间', () => {
  const item = (key, late = true, neutral = -1) => ({ name: `item_${key}`, name_loc: key, is_lategame_suggested: late, neutral_item_tier: neutral });
  const catalog = [item('phase_boots', false), item('blink'), item('blade_mail'), item('black_king_bar'),
    item('force_staff'), item('boots', false), item('tango', false), item('neutral', true, 1)];
  const replay = events => ({ duration: 1600, purchases: events.map(([key, time]) => ({ key, time })) });
  const records = [
    replay([['tango', -60], ['blade_mail', 790], ['phase_boots', 320], ['blink', 530], ['blink', 550], ['black_king_bar', 1500]]),
    replay([['boots', 140], ['phase_boots', 440], ['blink', 570], ['blade_mail', 850], ['force_staff', 1450]]),
    replay([['phase_boots', 370], ['force_staff', 510], ['neutral', 600], ['force_staff', 700], ['blink', 900], ['black_king_bar', 1700]]),
    replay([['tango', -58]]), replay([]), { duration: 2000, purchases: null },
  ];
  const stats = itemStats(records, catalog).equipmentPlans;
  assert.equal(stats.sample, 4);
  assert.equal(stats.core.sample, 4);
  assert.equal(stats.core.count, 2);
  assert.equal(stats.core.rate, 50);
  assert.deepEqual(stats.core.steps.map(s => [s.key, s.median]), [['phase_boots', 380], ['blink', 550], ['blade_mail', 820]]);
  assert.deepEqual(stats.situational.map(s => [s.key, s.count, s.rate, s.median]), [['force_staff', 2, 50, 980], ['black_king_bar', 1, 25, 1500]]);
  assert.equal(itemStats([], catalog).equipmentPlans.core, null);
  assert.equal(itemStats(records, []).equipmentPlans.core, null);
});

test('只统计可见的个人冠绝勋章，并用阵营字段判断结果', () => {
  const players = [{ hero_id: 2, rank_tier: 80, player_slot: 128 }, { hero_id: 17, rank_tier: 75, player_slot: 1 }];
  const match = { match_id: 1, start_time: 100, duration: 600, lobby_type: 7, game_mode: 22, radiant_win: false, players: [...players, ...Array(8).fill({})] };
  assert.equal(isRankedDetail(match, 100), true);
  assert.equal(isRankedDetail(match, 101), false);
  assert.equal(isRankedDetail({ ...match, lobby_type: 0 }, 100), false);
  assert.deepEqual(immortalPlayers([match]).map(x => [x.hero_id, x.won]), [[2, true]]);
});

test('技能选择率按可见升级次数计算，完整路线有独立分母', () => {
  const labels = abilityLabels({ abilities: [{ id: 10, name_loc: '战斗饥渴' }], talents: [{ id: 20, name_loc: '+{s:value} 力量', special_values: [{ name: 'value', values_float: [15] }] }] });
  const first = [10, 20, 10, 10, 20, 20, 10, 20, 10, 20];
  const s = skillStats([{ skills: first }, { skills: first }, { skills: [20] }, { skills: [10, null] }, {}], labels);
  assert.equal(s.skills[0].total, 4);
  assert.equal(s.skills[0].choices[0].rate, 75);
  assert.equal(s.skills[1].total, 2);
  assert.equal(s.skills[1].choices[0].name, '+15 力量');
  assert.equal(s.routes[0].rate, 100);
  assert.equal(s.routeSample, 2);
  assert.equal(rate(10, 0), null);
});

test('装备在节点内按场去重、只统计达到节点且有购买日志的比赛', () => {
  const list = [{ name: 'item_blink', name_loc: '闪烁匕首' }, { name: 'item_tango', name_loc: '树之祭祀' }];
  const stats = itemStats([
    { duration: 1600, purchases: [{ key: 'tango', time: -55 }, { key: 'blink', time: 1100 }, { key: 'blink', time: 500 }, { key: 'recipe_blink', time: 200 }] },
    { duration: 900, purchases: [{ key: 'blink', time: 600 }, { key: 'tango', time: 0 }] },
    { duration: 2200, purchases: null },
  ], list);
  assert.equal(stats.purchaseSample, 2);
  assert.equal(stats.items[0].items.find(x => x.key === 'tango').count, 1);
  assert.equal(stats.items[1].items.find(x => x.key === 'blink').median, 550);
  assert.equal(stats.items[2].total, 1);
  assert.equal(stats.items[2].items.find(x => x.key === 'blink').rate, 100);
  assert.equal(stats.items[3].total, 0);
  assert.equal(stats.items.flatMap(x => x.items).some(x => x.key === 'recipe_blink'), false);
});

function mockTerminal() {
  const terminal = new EventEmitter();
  terminal.exit = code => terminal.emit('exit', code);
  return terminal;
}

test('一键启动只在地址可用后打开网页；终端关闭或 Ctrl+C 后释放端口', async t => {
  for (const signal of ['SIGHUP', 'SIGINT']) {
    const terminal = mockTerminal();
    const opened = [];
    const server = serveLocal({ port: 0, autoOpen: true, openPage: url => opened.push(url), terminal });
    t.after(() => { server.close(); server.closeAllConnections(); });
    assert.deepEqual(opened, []);
    await once(server, 'listening');
    const { port } = server.address();
    assert.deepEqual(opened, [`http://${localHost}:${port}`]);
    const response = await fetch(opened[0]);
    assert.equal(response.status, 200);
    await response.text();
    const exited = once(terminal, 'exit');
    terminal.emit(signal);
    assert.deepEqual(await exited, [0]);
    assert.equal(server.listening, false);
    assert.equal(terminal.listenerCount(signal), 0);
    const rebound = makeServer().listen(port, localHost);
    t.after(() => rebound.close());
    await once(rebound, 'listening');
  }
});

test('不开浏览器模式保留；如果端口被占用，不打开网页也不停止原服务', async t => {
  const openPage = t.mock.fn();
  const owner = serveLocal({ port: 0, openPage, terminal: mockTerminal() });
  t.after(() => owner.close());
  await once(owner, 'listening');
  const { port } = owner.address();
  const terminal = mockTerminal();
  const log = t.mock.method(console, 'error', () => {});
  const duplicate = serveLocal({ port, autoOpen: true, openPage, terminal });
  const [error] = await once(duplicate, 'error');
  assert.equal(error.code, 'EADDRINUSE');
  assert.equal(terminal.exitCode, 1);
  assert.equal(terminal.listenerCount('SIGHUP'), 0);
  assert.match(log.mock.calls[0].arguments[0], /端口 .* 已被占用/);
  assert.equal(openPage.mock.callCount(), 0);
  assert.equal(owner.listening, true);
});

test('本地 HTTP：浏览器首页、错误校验、真实接口形状（隔离网络）', async t => {
  const actualFetch = globalThis.fetch;
  let newPatch = false;
  let failPatch = false;
  let noMatches = false;
  const matches = Array.from({ length: 10 }, (_, i) => ({ hero_id: i === 0 ? 2 : 100+i, rank_tier: 80, player_slot: i < 5 ? i : i+123, ability_upgrades_arr: [5007], purchase_log: [] }));
  const fixture = t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('herolist')) return Response.json({ result: { data: { heroes: [{ id: 2, name: 'npc_dota_hero_axe', name_loc: '斧王', name_english_loc: 'Axe' }] } } });
    if (url.pathname.endsWith('patchnoteslist')) {
      if (failPatch) return Response.json({}, { status: 503 });
      const patches = [{ patch_number: '7.41', patch_timestamp: 100_000 }];
      if (newPatch) patches.push({ patch_number: '7.41a', patch_timestamp: 200_000 });
      return Response.json({ patches });
    }
    if (url.hostname === 'api.steampowered.com') {
      const newsitems = [{ title: '7.41 Gameplay Patch', date: 130_000 }];
      if (newPatch) newsitems.push({ title: '7.41a Gameplay Patch', date: 220_000 });
      return Response.json({ appnews: { newsitems } });
    }
    if (url.pathname.endsWith('herodata')) return Response.json({ result: { data: { heroes: [{ abilities: [{ id: 5007, name_loc: '狂战士之吼' }] }] } } });
    if (url.pathname.endsWith('itemlist')) return Response.json({ result: { data: { itemabilities: [{ name: 'item_blink', name_loc: '闪烁匕首', is_lategame_suggested: true }] } } });
    if (url.pathname.endsWith('/matches/500')) return Response.json({ match_id: 500, start_time: newPatch ? 250_000 : 150_000, duration: 800, lobby_type: 7, game_mode: 22, radiant_win: true, players: matches });
    if (url.pathname.endsWith('/explorer')) {
      const sql = url.searchParams.get('sql');
      assert.match(sql, newPatch ? /start_time\s*>=\s*220000/ : /start_time\s*>=\s*130000/);
      if (noMatches) return Response.json({ rows: [] });
      if (sql.includes('FROM matches m')) return Response.json({ rows: [{ match_id: 499, duration: 1200, skills: [5007], purchases: [{ key: 'blink', time: 580 }] }] });
      if (sql.startsWith('SELECT match_id FROM public_matches')) return Response.json({ rows: [{ match_id: 500 }] });
      if (sql.includes('floor(avg_rank_tier')) return Response.json({ rows: [{ rank: 4, picks: newPatch ? 8 : 33, wins: newPatch ? 2 : 17 }] });
      if (sql.includes('avg_rank_tier>=50') && !sql.includes('LIMIT 80000')) return Response.json({ err: 'Query read timeout' }, { status: 400 });
      if (sql.includes('LIMIT 80000')) return Response.json({ rows: [{ hero_id: 2, picks: 30, wins: 15 }] });
      return Response.json({ rows: [{ hero_id: 2, picks: 33, wins: 17 }] });
    }
    throw new Error(`unexpected fixture request ${url}`);
  });
  const server = makeServer({ refreshCooldownMs: 0 }).listen(0, localHost);
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const url = `http://${localHost}:${server.address().port}`;
  const call = (path, init) => actualFetch(url + path, init);
  const post = path => call(path, { method: 'POST', headers: { Origin: url, 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal((await call('/')).status, 200);
  assert.equal((await call('/style.css')).headers.get('Content-Type'), 'text/css; charset=utf-8');
  assert.equal((await call('/api/rank?rank=9')).status, 400);
  assert.equal((await call('/api/lookup?q=nonexistent')).status, 404);
  const data = await (await call('/api/lookup?q=' + encodeURIComponent('斧王'))).json();
  assert.equal(data.hero.zh, '斧王');
  assert.equal(data.ranks.rows[3].picks, 33);
  assert.equal(data.ranks.rows[7].rate, 100);
  assert.equal(data.builds.skills[0].choices[0].name, '狂战士之吼');
  assert.equal(data.builds.items[1].items[0].name, '闪烁匕首');
  const board = await (await call('/api/rank?rank=4')).json();
  assert.equal(board.rows[0].wins, 17);
  const fallback = await (await call('/api/rank?rank=5')).json();
  assert.equal(fallback.rows[0].picks, 30);
  assert.match(fallback.note, /80,000 场/);
  assert.equal((await call('/api/refresh')).status, 405);
  assert.equal((await call('/api/refresh', { method: 'POST', headers: { Origin: 'https://example.com' } })).status, 403);
  assert.equal((await post('/api/refresh?q=axe&rank=4')).status, 400);
  assert.equal((await (await call('/api/catalog')).json()).patch.name, '7.41');
  newPatch = true;
  assert.equal((await (await call('/api/catalog')).json()).patch.name, '7.41');
  const response = await post('/api/refresh?q=' + encodeURIComponent('斧王'));
  assert.equal(response.status, 200);
  const refreshed = await response.json();
  assert.equal(refreshed.patch.name, '7.41a');
  assert.equal(refreshed.lookup.patch.since, 220_000);
  assert.equal(refreshed.lookup.ranks.rows[3].picks, 8);
  assert.equal(refreshed.lookup.ranks.rows[7].rate, 100);
  assert.equal(refreshed.lookup.builds.equipmentPlans.core.steps[0].name, '闪烁匕首');
  assert.match(refreshed.lookup.hero.proBuildsUrl, /^https:\/\/dota2protracker\.com\/hero\/Axe\?section=builds$/);
  assert.ok(Number.isFinite(Date.parse(refreshed.refreshedAt)));
  const refreshedRank = await (await post('/api/refresh?rank=4')).json();
  assert.equal(refreshedRank.board.rank, 4);
  assert.equal(refreshedRank.board.patch.name, '7.41a');
  noMatches = true;
  const emptyResponse = await post('/api/refresh?q=axe');
  assert.equal(emptyResponse.status, 200);
  const empty = await emptyResponse.json();
  assert.equal(empty.patch.name, '7.41a');
  assert.equal(empty.lookup.builds.equipmentPlans.sample, 0);
  assert.ok(empty.lookup.ranks.rows.every(r => r.rate === null));
  failPatch = true;
  const unavailable = await post('/api/refresh');
  assert.equal(unavailable.status, 502);
  assert.match((await unavailable.json()).error, /503/);
  assert.ok(fixture.mock.callCount() >= 6);
});

test('阵容匹配按指定阵营取交集，不受槽位顺序影响，并跟随最新补丁刷新', async t => {
  clearMetadataCaches();
  clearStatsCaches();
  t.after(() => { clearMetadataCaches(); clearStatsCaches(); });
  const actualFetch = globalThis.fetch;
  const radiant = [61, 2, 5, 6, 7];
  const dire = [80, 8, 9, 10, 11];
  let newPatch = false;
  let aggregateCalls = 0;
  let explorerUnavailable = false;
  const matches = [
    [129_999, 42, radiant, dire, true],
    [150_000, 42, radiant, dire, true],
    [151_000, 52, [2, 6, 61, 5, 7], [10, 11, 9, 80, 8], false],
    [152_000, 43, [61, 3, 5, 6, 7], dire, false],
    [153_000, 42, dire, radiant, false],
    [154_000, 42, [61, 80, 2, 5, 6], [3, 8, 9, 10, 11], true],
  ];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('herolist')) {
      const heroes = [...new Set([...radiant, ...dire, 3])].map(id => ({ id, name: `npc_dota_hero_h${id}`, name_loc: `测试英雄${id}`, name_english_loc: `Hero ${id}` }));
      return Response.json({ result: { data: { heroes } } });
    }
    if (url.pathname.endsWith('patchnoteslist')) return Response.json({ patches: [{ patch_number: newPatch ? '7.41a' : '7.41', patch_timestamp: newPatch ? 200_000 : 100_000 }] });
    if (url.hostname === 'api.steampowered.com') return Response.json({ appnews: { newsitems: [{ title: `${newPatch ? '7.41a' : '7.41'} Gameplay Patch`, date: newPatch ? 220_000 : 130_000 }] } });
    if (url.pathname.endsWith('/explorer')) {
      aggregateCalls++;
      if (explorerUnavailable) return Response.json({}, { status: 503 });
      const sql = url.searchParams.get('sql');
      assert.match(sql, /count\(\*\) FILTER \(WHERE radiant_win\)/i);
      assert.match(sql, /FROM public_matches WHERE/);
      assert.match(sql, /lobby_type=7 AND game_mode=22 AND duration>=600/);
      const since = Number(sql.match(/start_time >= (\d+)/)?.[1]);
      assert.equal(since, newPatch ? 220_000 : 130_000);
      const rankClauses = sql.match(/avg_rank_tier>=(\d+) AND avg_rank_tier<(\d+)/);
      const predicates = sql.match(/\d+=ANY\((?:radiant|dire)_team\)/g);
      assert.ok(predicates?.length && sql.includes(`AND ${predicates.join(' AND ')}`));
      const ids = side => [...sql.matchAll(new RegExp(`(\\d+)=ANY\\(${side}_team\\)`, 'g'))].map(m => Number(m[1]));
      const [radiantIds, direIds] = [ids('radiant'), ids('dire')];
      const eligible = (newPatch ? [...matches, [230_000, 42, radiant, dire, false]] : matches).filter(([start, avg, r, d]) =>
        start >= since && (!rankClauses || (avg >= Number(rankClauses[1]) && avg < Number(rankClauses[2]))) &&
        radiantIds.every(id => r.includes(id)) && direIds.every(id => d.includes(id)));
      return Response.json({ rows: [{ matches: eligible.length, radiant_wins: eligible.filter(m => m[4]).length }] });
    }
    throw new Error(`Unexpected upstream URL ${url.hostname}${url.pathname}`);
  });

  const server = makeServer({ refreshCooldownMs: 0 }).listen(0, localHost);
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const root = `http://${localHost}:${server.address().port}`;
  const call = (path, init) => actualFetch(root + path, init);
  const page = await call('/?view=lineup');
  assert.equal(page.status, 200);
  const html = await page.text();
  for (const id of ['nav-lineup', 'lineup-radiant', 'lineup-dire', 'lineup-results']) assert.ok(html.includes(`id="${id}"`));
  const query = async suffix => {
    const res = await call('/api/lineup' + suffix);
    const body = await res.json();
    assert.equal(res.status, 200, body.error);
    return body;
  };
  for (const bad of ['', '?radiant=61,61', '?radiant=61&dire=61', '?dire=2,3,5,6,7,8', '?radiant=61+OR+1',
    '?radiant=61&radiant=2', '?radiant=61&rank=8', '?radiant=999', '?radiant=2,']) {
    assert.equal((await call('/api/lineup' + bad)).status, 400, bad);
  }
  assert.equal(aggregateCalls, 0);
  const partial = await query('?radiant=61,2&dire=80');
  assert.deepEqual([partial.rank, partial.matches, partial.radiantWins, partial.direWins, partial.radiantRate, partial.direRate], [null, 2, 1, 1, 50, 50]);
  assert.equal((await query('?radiant=2,61&dire=80')).matches, 2);
  assert.equal(aggregateCalls, 1);
  const ranked = await query('?radiant=2,61&dire=80&rank=4');
  assert.deepEqual([ranked.label, ranked.matches, ranked.radiantRate], ['统帅', 1, 100]);
  const swapped = await query('?radiant=80&dire=61,2');
  assert.deepEqual([swapped.matches, swapped.radiantRate, swapped.direRate], [1, 0, 100]);
  const full = await query(`?radiant=${radiant.join(',')}&dire=${dire.join(',')}`);
  assert.deepEqual([full.radiant, full.dire, full.matches], [radiant, dire, 2]);
  assert.equal((await query('?radiant=61')).matches, 4);
  const empty = await query('?radiant=61,2&dire=80,3');
  assert.deepEqual([empty.matches, empty.radiantRate, empty.direRate], [0, null, null]);
  explorerUnavailable = true;
  const failure = await call('/api/lineup?dire=80');
  assert.equal(failure.status, 502);
  assert.match((await failure.json()).error, /HTTP 503/);
  explorerUnavailable = false;
  assert.equal((await query('?dire=80')).matches, 3);

  newPatch = true;
  assert.equal((await query('?radiant=61,2&dire=80')).patch.name, '7.41');
  const init = { method: 'POST', headers: { Origin: root, 'Sec-Fetch-Site': 'same-origin' } };
  assert.equal((await call('/api/refresh?q=axe&radiant=61', init)).status, 400);
  const response = await call('/api/refresh?radiant=61,2&dire=80&rank=4', init);
  const refreshed = await response.json();
  assert.equal(response.status, 200, refreshed.error);
  assert.equal(refreshed.patch.name, '7.41a');
  assert.equal(refreshed.lineup.patch.since, 220_000);
  assert.deepEqual([refreshed.lineup.rank, refreshed.lineup.matches, refreshed.lineup.radiantRate], [4, 1, 0]);
  assert.equal((await query('?radiant=61,2&dire=80')).patch.name, '7.41a');
});

function roleFixture(ids, dire = false) {
  const lanes = [1, 2, 3, 3, 1];
  const lhEarly = [22, 20, 15, 3, 4];
  const lhLate = [60, 51, 42, 8, 9];
  return ids.map((hero_id, i) => ({ hero_id, player_slot: (dire ? 128 : 0) + 4 - i, lane_role: lanes[i],
    times: [0, 60, 300, 600], lh_t: [0, 1, lhEarly[i], lhLate[i]], gold_t: [600, 800, 1200, lhLate[i] * 45 + 1300] }));
}

test('前期位置推断区分同路核心和辅助，不用结算经济或座位硬猜', () => {
  const radiant = [61, 2, 5, 6, 7], dire = [80, 8, 9, 10, 11];
  const players = [...roleFixture(radiant), ...roleFixture(dire, true)];
  const before = inferMatchPositions(players);
  assert.deepEqual(radiant.map(id => before.radiant.get(id)), [1, 2, 3, 4, 5]);
  assert.deepEqual(dire.map(id => before.dire.get(id)), [1, 2, 3, 4, 5]);
  assert.deepEqual(inferMatchPositions(players.toReversed().map(p => ({ ...p, total_gold: p.hero_id * 1000 }))), before);
  players[3].is_roaming = true;
  assert.deepEqual(radiant.map(id => inferMatchPositions(players).radiant.get(id)), [1, 2, 3, undefined, undefined]);
  players[0].times = [0, 60, 301, 600];
  assert.equal(inferMatchPositions(players).radiant.size, 0);
  assert.equal(inferMatchPositions(players).dire.size, 5);
  players[0].player_slot = players[1].player_slot;
  assert.equal(inferMatchPositions(players), null);
});

test('阵容位置试用接口只汇总明确匹配位置的对局，位置变动复用样本，刷新跟随新补丁', async t => {
  clearMetadataCaches(); clearStatsCaches();
  t.after(() => { clearMetadataCaches(); clearStatsCaches(); });
  const actualFetch = globalThis.fetch;
  const radiant = [61, 2, 5, 6, 7], dire = [80, 8, 9, 10, 11];
  const candidateIds = Array.from({ length: 25 }, (_, i) => i + 501);
  let newPatch = false, calls = 0, detailCalls = 0;
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('herolist')) return Response.json({ result: { data: { heroes: [...radiant, ...dire].map(id => ({ id, name: `npc_dota_hero_h${id}`, name_loc: `测试英雄${id}`, name_english_loc: `Hero ${id}` })) } } });
    if (url.pathname.endsWith('patchnoteslist')) return Response.json({ patches: [{ patch_number: newPatch ? '7.41a' : '7.41', patch_timestamp: newPatch ? 200_000 : 100_000 }] });
    if (url.hostname === 'api.steampowered.com') return Response.json({ appnews: { newsitems: [{ title: `${newPatch ? '7.41a' : '7.41'} Gameplay Patch`, date: newPatch ? 220_000 : 130_000 }] } });
    if (url.pathname.endsWith('/parsedMatches')) return Response.json([{ match_id: newPatch ? 601 : 523 }]);
    if (url.pathname.endsWith('/explorer')) {
      calls++;
      const sql = url.searchParams.get('sql');
      assert.match(sql, /^SELECT match_id FROM public_matches/);
      assert.match(sql, /61=ANY\(radiant_team\) AND 80=ANY\(dire_team\)/);
      assert.match(sql, new RegExp(`start_time >= ${newPatch ? 220000 : 130000}`));
      if (newPatch) assert.match(sql, /AND avg_rank_tier>=40 AND avg_rank_tier<50/);
      assert.match(sql, new RegExp(`ORDER BY \\(match_id IN \\(${newPatch ? 601 : 523}\\)\\) DESC, match_id DESC LIMIT 25$`));
      return Response.json({ rows: (newPatch ? [601] : [523, ...candidateIds.toReversed().filter(id => id !== 523)]).map(match_id => ({ match_id })) });
    }
    const matchId = Number(url.pathname.match(/\/matches\/(\d+)$/)?.[1]);
    if (matchId) {
      detailCalls++;
      if (matchId === 521) return Response.json({}, { status: 503 });
      const players = [...roleFixture(matchId === 523 ? [5, 2, 61, 6, 7] : radiant), ...roleFixture(dire, true)];
      if (![523, 524, 525, 601].includes(matchId)) for (const p of players) delete p.lh_t;
      return Response.json({ match_id: matchId, start_time: newPatch ? 230_000 : 150_000, duration: 2300,
        lobby_type: 7, game_mode: 22, radiant_win: matchId === 525, players });
    }
    throw new Error(`Unexpected upstream ${url.hostname}${url.pathname}`);
  });
  const server = makeServer({ refreshCooldownMs: 0 }).listen(0, localHost);
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const root = `http://${localHost}:${server.address().port}`;
  const get = suffix => actualFetch(root + '/api/lineup?' + suffix);
  const direArg = '&dire=80,0,0,0,0';
  const first = 'positions=1&radiant=61,0,0,0,0' + direArg;
  for (const bad of ['positions=0&radiant=61', 'positions=1&radiant=61', 'positions=1&radiant=61,0,0,0,0',
    'positions=1&radiant=0,0,0,0,0&dire=0,0,0,0,0', 'positions=1&radiant=61,61,0,0,0' + direArg,
    'positions=1&radiant=999,0,0,0,0' + direArg, first + '&positions=1', first + '&rank=8', 'radiant=61,0']) {
    assert.equal((await get(bad)).status, 400, bad);
  }
  const response = await get(first);
  const stats = await response.json();
  assert.equal(response.status, 200, stats.error);
  assert.deepEqual([stats.mode, stats.trial, stats.radiant, stats.dire], ['position', true, [61, null, null, null, null], [80, null, null, null, null]]);
  assert.deepEqual([stats.matches, stats.radiantWins, stats.direWins, stats.radiantRate], [2, 1, 1, 50]);
  assert.deepEqual(stats.sample, { limit: 24, candidates: 24, classified: 3, mismatched: 1, unclassified: 20, failed: 1, capped: true });
  const swap = await (await get('positions=1&radiant=0,0,61,0,0' + direArg)).json();
  assert.deepEqual([swap.matches, swap.radiantWins, swap.radiantRate, swap.sample.mismatched], [1, 0, 0, 2]);
  const noMatch = await (await get('positions=1&radiant=0,0,0,0,61' + direArg)).json();
  assert.deepEqual([noMatch.matches, noMatch.radiantRate, noMatch.sample.classified], [0, null, 3]);
  assert.deepEqual([calls, detailCalls], [1, 24]);
  newPatch = true;
  const refresh = await actualFetch(root + '/api/refresh?' + first + '&rank=4', { method: 'POST', headers: { Origin: root } });
  const update = await refresh.json();
  assert.equal(refresh.status, 200, update.error);
  assert.deepEqual([update.patch.name, update.lineup.patch.name, update.lineup.trial, update.lineup.rank, update.lineup.direWins], ['7.41a', '7.41a', true, 4, 1]);
  assert.equal(update.lineup.sample.capped, false);
});
