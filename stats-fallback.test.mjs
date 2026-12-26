import test from 'node:test';
import assert from 'node:assert/strict';
import { clearStatsCaches, getHeroRanks, getRankBoard } from './stats.mjs';

const patch = { name: '7.42a', since: 1000, conservative: false };
const heroes = [{ id: 2, zh: '斧王', en: 'Axe', slug: 'axe' }];
const detail = {
  match_id: 9001, start_time: 1100, duration: 1800, lobby_type: 7, game_mode: 22, radiant_win: true,
  players: Array.from({ length: 10 }, (_, index) => ({
    hero_id: index + 2,
    rank_tier: index === 0 || index === 1 ? 80 : 75,
    player_slot: index < 5 ? index : 128 + index - 5,
    ability_upgrades_arr: [5007], purchase_log: [],
  })),
};

function fixtures(t, rejectRate) {
  clearStatsCaches();
  t.after(() => clearStatsCaches());
  const calls = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.hostname !== 'api.opendota.com') throw new Error(`unexpected upstream ${url}`);
    if (url.pathname.endsWith('/matches/9001')) return Response.json(detail);
    assert.equal(url.pathname, '/api/explorer');
    const sql = url.searchParams.get('sql');
    calls.push(sql);
    if (rejectRate) return Response.json({ error: 'minute rate limit exceeded' }, { status: 429 });
    if (sql.includes('ORDER BY match_id DESC LIMIT 80000')) {
      if (sql.startsWith('SELECT match_id')) return Response.json({ rows: [{ match_id: 9001 }] });
      if (sql.includes('floor(avg_rank_tier')) return Response.json({ rows: [{ rank: 4, picks: 20, wins: 11 }] });
      return Response.json({ rows: [{ hero_id: 2, picks: 40, wins: 22 }] });
    }
    return Response.json({ err: 'Query read timeout' }, { status: 400 });
  });
  return calls;
}

test('排位胜率全补丁查询超时时回退到当前补丁的有限样本并明确标注', async t => {
  const calls = fixtures(t, false);
  const result = await getHeroRanks(patch, heroes[0]);
  assert.equal(result.error, undefined);
  assert.equal(result.bounded, true);
  assert.equal(result.rows[3].rate, 55);
  assert.equal(result.rows[3].picks, 20);
  assert.equal(result.rows[7].picks, 1, '只计当前英雄，不能把同队其他冠绝玩家计入');
  assert.equal(result.rows[7].rate, 100);
  assert.deepEqual(result.coverage, { matches: 1, failed: 0, limit: 12 });
  assert.match(result.note, /最近最多 80,000 场/);
  assert.match(result.note, /有限样本/);
  assert.ok(calls.some(sql => sql.includes('LIMIT 80000') && sql.includes('start_time >= 1000')));
  assert.ok(calls.some(sql => sql.startsWith('SELECT match_id') && sql.includes('LIMIT 80000')));
  // The full-patch aggregation is always tried first.
  assert.ok(calls.findIndex(sql => !sql.includes('LIMIT 80000')) < calls.findIndex(sql => sql.includes('LIMIT 80000')));
});

test('段位榜单全补丁查询超时时回退到有限样本并保留真实胜率', async t => {
  const calls = fixtures(t, false);
  const board = await getRankBoard(patch, 4, heroes);
  assert.equal(board.bounded, true);
  assert.equal(board.coverage, null);
  assert.equal(board.rows[0].rate, 55);
  assert.equal(board.rows[0].picks, 40);
  assert.match(board.note, /先取最近最多 80,000 场公开对局，再按当前补丁、排位条件及勋章筛选/);
  assert.ok(calls.length >= 2);
  const fallbackAt = calls.findIndex(sql => sql.includes('LIMIT 80000'));
  assert.ok(fallbackAt > 0, 'the full query is tried before the bounded query');
  assert.ok(calls.slice(fallbackAt).every(sql => sql.includes('LIMIT 80000')));
  const immortal = await getRankBoard(patch, 8, heroes);
  assert.deepEqual(immortal.coverage, { matches: 1, failed: 0, limit: 24 });
  assert.equal(immortal.rows[0].picks, 1);
});

test('限流不是 SQL 超时：不把 429 当作样本空结果或触发有限回退', async t => {
  const calls = fixtures(t, true);
  await assert.rejects(getRankBoard(patch, 4, heroes), error => error.upstreamStatus === 429);
  assert.equal(calls.length, 1);
  const ranks = await getHeroRanks(patch, heroes[0]);
  assert.match(ranks.error, /暂时无法读取胜率数据/);
  assert.equal(ranks.bounded, false);
  assert.equal(ranks.coverage, null);
  assert.ok(ranks.rows.every(row => row.rate === null));
  assert.match(ranks.note, /429|请求频率受限/);
});

for (const aggregate of [false, true]) for (const immortal of [false, true]) {
  test(`回退范围独立标注：平均勋章=${aggregate}，冠绝=${immortal}`, async t => {
    clearStatsCaches();
    t.after(clearStatsCaches);
    t.mock.method(globalThis, 'fetch', async url => {
      const sql = url.searchParams.get('sql');
      const average = sql.includes('floor(');
      if ((average ? aggregate : immortal) && !sql.includes('LIMIT 80000')) return new Response('', { status: 504 });
      return Response.json({ rows: average ? [{ rank: 4, picks: aggregate ? 20 : 90000, wins: 10 }] : [] });
    });
    const data = await getHeroRanks(patch, heroes[0]);
    assert.equal(data.aggregateBounded, aggregate);
    assert.equal(data.immortalBounded, immortal);
    assert.equal(data.bounded, aggregate || immortal);
    assert.equal(data.rows[3].picks, aggregate ? 20 : 90000);
    assert.equal(/平均勋章统计(与冠绝候选)?使用有限样本/.test(data.note), aggregate);
    assert.equal(data.note.includes('冠绝候选使用有限样本'), immortal);
  });
}

test('普通 HTTP 400 不触发第二次查询', async t => {
  clearStatsCaches();
  t.after(clearStatsCaches);
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ err: 'invalid column' }, { status: 400 }));
  await assert.rejects(getRankBoard(patch, 4, heroes), e => e.upstreamStatus === 400);
  assert.equal(fetch.mock.callCount(), 1);
});

for (const limited of [false, true]) {
  test(`候选去重并仅补查失败详情：${limited ? '遵循 Retry-After' : '比赛 ID 不符'}`, async t => {
    clearStatsCaches();
    t.after(clearStatsCaches);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const calls = [];
    t.mock.method(globalThis, 'fetch', async url => {
      if (url.pathname.endsWith('/explorer')) {
        const ids = url.searchParams.get('sql').startsWith('SELECT match_id') ? [9001, 9001, 9002] : [];
        return Response.json({ rows: ids.map(match_id => ({ match_id })) });
      }
      const id = Number(url.pathname.split('/').at(-1));
      calls.push(id);
      if (id === 9001) return Response.json(detail);
      if (calls.length === 2) return limited ? new Response('', { status: 429, headers: { 'Retry-After': '120' } }) : Response.json(detail);
      return Response.json({ ...detail, match_id: id, radiant_win: false });
    });
    const lookup = () => getHeroRanks(patch, heroes[0]);
    const partial = await lookup();
    assert.equal(partial.rows[7].picks, 1);
    assert.deepEqual(partial.coverage, { matches: 1, failed: 1, limit: 12 });
    assert.match(partial.note, /另有 1 场/);
    now += (limited ? 120000 : 60000) - 1;
    assert.equal((await lookup()).rows[7].picks, 1);
    assert.deepEqual(calls, [9001, 9002]);
    now++;
    const recovered = await lookup();
    assert.equal(recovered.rows[7].picks, 2);
    assert.equal(recovered.rows[7].rate, 50);
    assert.deepEqual(recovered.coverage, { matches: 2, failed: 0, limit: 12 });
    assert.deepEqual(calls, [9001, 9002, 9002]);
  });
}
