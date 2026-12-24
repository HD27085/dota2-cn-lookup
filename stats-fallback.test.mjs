import test from 'node:test';
import assert from 'node:assert/strict';
import { clearStatsCaches, getHeroRanks, getRankBoard } from './stats.mjs';

const patch = { name: '7.42a', since: 1000, conservative: false };
const heroes = [{ id: 2, zh: '斧王', en: 'Axe', slug: 'axe' }];
const detail = {
  match_id: 9001, start_time: 1100, duration: 1800, lobby_type: 7, game_mode: 22, radiant_win: true,
  players: Array.from({ length: 10 }, (_, index) => ({
    hero_id: index < 5 ? 2 : index,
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
  assert.equal(result.rows[7].picks, 2, 'immortal rows still require visible individual immortal badges');
  assert.equal(result.rows[7].rate, 100);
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
  assert.equal(board.rows[0].rate, 55);
  assert.equal(board.rows[0].picks, 40);
  assert.match(board.note, /最近最多 80,000 场/);
  assert.ok(calls.length >= 2);
  const fallbackAt = calls.findIndex(sql => sql.includes('LIMIT 80000'));
  assert.ok(fallbackAt > 0, 'the full query is tried before the bounded query');
  assert.ok(calls.slice(fallbackAt).every(sql => sql.includes('LIMIT 80000')));
});

test('限流不是 SQL 超时：不把 429 当作样本空结果或触发有限回退', async t => {
  const calls = fixtures(t, true);
  await assert.rejects(getRankBoard(patch, 4, heroes), error => error.upstreamStatus === 429);
  assert.equal(calls.length, 1);
  const ranks = await getHeroRanks(patch, heroes[0]);
  assert.match(ranks.error, /暂时无法读取胜率数据/);
  assert.equal(ranks.bounded, false);
  assert.ok(ranks.rows.every(row => row.rate === null));
  assert.match(ranks.note, /429|请求频率受限/);
});
