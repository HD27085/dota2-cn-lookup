import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { resolveHero, makeServer, serveLocal, localHost } from './dota.mjs';
import { chooseCutoff, latestPatch, findHeroes, memoize } from './sources.mjs';
import { abilityLabels, immortalPlayers, isRankedDetail, itemStats, skillStats, rate } from './stats.mjs';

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
