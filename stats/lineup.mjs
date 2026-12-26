import { MINUTE, memoize } from '../sources.mjs';
import { RANKS, modeNote, averageNote, explorer, int, rankedFilter, rate } from './common.mjs';

function lineupFilter(since, rank, radiant, dire) {
  const teamFilters = [
    ...radiant.map(id => `${int(id, '英雄 ID')}=ANY(radiant_team)`),
    ...dire.map(id => `${int(id, '英雄 ID')}=ANY(dire_team)`),
  ];
  const rankFilter = rank === null ? '' : `AND avg_rank_tier>=${rank * 10} AND avg_rank_tier<${(rank + 1) * 10}`;
  return `${rankedFilter(since)} AND ${teamFilters.join(' AND ')} ${rankFilter}`;
}

const fetchLineupCounts = memoize(async key => {
  const [since, rank, radiant, dire] = JSON.parse(key);
  const [row] = await explorer(`SELECT count(*)::int AS matches, count(*) FILTER (WHERE radiant_win)::int AS radiant_wins
    FROM public_matches WHERE ${lineupFilter(since, rank, radiant, dire)}`);
  if (!row || !Number.isSafeInteger(row.matches) || !Number.isSafeInteger(row.radiant_wins) ||
      row.radiant_wins < 0 || row.radiant_wins > row.matches) throw new Error('OpenDota 未返回有效的阵容汇总');
  return row;
}, 12 * MINUTE);

const proMatchLimit = 10_000;
const fetchProLineups = memoize(async asOf => {
  const since = int(Number(asOf), '补丁时间');
  const until = Math.floor(Date.now() / 1000);
  const rows = await explorer(`SELECT m.match_id, m.start_time, m.radiant_win, l.leagueid, l.name AS league, l.tier,
      array_agg(p.hero_id ORDER BY p.player_slot) FILTER (WHERE p.player_slot BETWEEN 0 AND 4) AS radiant_team,
      array_agg(p.hero_id ORDER BY p.player_slot) FILTER (WHERE p.player_slot BETWEEN 128 AND 132) AS dire_team
    FROM matches m JOIN leagues l ON l.leagueid=m.leagueid JOIN player_matches p ON p.match_id=m.match_id
    WHERE m.start_time >= ${since} AND m.start_time <= ${until} AND m.duration>=600 AND m.game_mode=2
      AND l.tier IN ('professional','premium') AND m.radiant_win IS NOT NULL
    GROUP BY m.match_id, m.start_time, m.radiant_win, l.leagueid, l.name, l.tier
    HAVING array_agg(p.player_slot::int ORDER BY p.player_slot) = ARRAY[0,1,2,3,4,128,129,130,131,132]
      AND count(DISTINCT p.hero_id) FILTER (WHERE p.hero_id>0)=10
    ORDER BY m.start_time DESC, m.match_id DESC LIMIT ${proMatchLimit + 1}`);
  const ids = new Set();
  const games = rows.slice(0, proMatchLimit).map(row => {
    const { match_id: id, start_time: start, leagueid, league, tier, radiant_win: radiantWon, radiant_team, dire_team } = row ?? {};
    const team = values => Array.isArray(values) && values.length === 5 && values.every(n => Number.isSafeInteger(n) && n > 0);
    if (!Number.isSafeInteger(id) || id <= 0 || ids.has(id) || !Number.isSafeInteger(start) || start < since || start > until ||
        !Number.isSafeInteger(leagueid) || leagueid <= 0 || !['professional', 'premium'].includes(tier) ||
        typeof radiantWon !== 'boolean' || !team(radiant_team) || !team(dire_team) || new Set([...radiant_team, ...dire_team]).size !== 10) {
      throw new Error('OpenDota 未返回有效的职业赛事阵容');
    }
    ids.add(id);
    return { id, leagueid, league: typeof league === 'string' && league.trim() ? league.trim() : `联赛 #${leagueid}`,
      radiantWon, radiant: radiant_team, dire: dire_team };
  });
  return { games, capped: rows.length > proMatchLimit };
}, 12 * MINUTE);

async function getProLineupStats(patch, { radiant, dire }) {
  const { games, capped } = await fetchProLineups(String(patch.since));
  const leagues = new Set(games.map(game => game.leagueid)).size;
  const examples = [];
  let matches = 0, radiantWins = 0;
  for (const game of games) {
    if (!radiant.every(id => game.radiant.includes(id)) || !dire.every(id => game.dire.includes(id))) continue;
    matches++;
    radiantWins += Number(game.radiantWon);
    if (examples.length < 5) examples.push({ id: game.id, league: game.league, radiantWon: game.radiantWon });
  }
  const direWins = matches - radiantWins;
  const note = [
    '数据来自 OpenDota：仅计标记为职业或顶级联赛的队长模式，排除不足 10 分钟或没有完整十人阵容及胜负的对局。英雄须同时出现在指定阵营，空槽不限，不按位置。',
    `当前补丁公开入库且符合条件的样本：${leagues} 个联赛、${games.length} 场；非全量赛事。`,
    capped ? `数据较多，只统计最近 ${proMatchLimit} 场。` : '',
    patch.conservative ? '补丁发布时间未精确确认，仅计补丁日期一天之后的对局。' : '',
  ].filter(Boolean).join(' ');
  return { mode: 'pro', patch, radiant, dire, rank: null, label: '职业赛事', matches, radiantWins, direWins,
    radiantRate: rate(radiantWins, matches), direRate: rate(direWins, matches),
    coverage: { games: games.length, leagues, capped }, examples, note };
}

export async function getLineupStats(patch, { rank, radiant, dire, scope }) {
  if (scope === 'pro') return getProLineupStats(patch, { radiant, dire });
  if (rank !== null && (!Number.isInteger(rank) || rank < 1 || rank > 7)) throw new Error('无效的阵容段位');
  const sorted = ids => ids.slice().sort((a, b) => a - b);
  const key = JSON.stringify([patch.since, rank, sorted(radiant), sorted(dire)]);
  const label = rank === null ? '不限段位' : RANKS[rank - 1];
  const { matches, radiant_wins: radiantWins } = await fetchLineupCounts(key);
  const direWins = matches - radiantWins;
  const note = [modeNote, '所选英雄必须同时出现在指定阵营，空槽不限；槽位顺序与一到五号位都不参与筛选。',
    rank === null ? '包含有可见勋章记录的排位样本。' : averageNote,
    patch.conservative ? '补丁发布时间未精确确认，仅计补丁日期一天之后的对局。' : '',
  ].filter(Boolean).join(' ');
  return { patch, radiant, dire, rank, label, matches, radiantWins, direWins,
    radiantRate: rate(radiantWins, matches), direRate: rate(direWins, matches), note };
}

export function clearLineupCaches() {
  fetchLineupCounts.clear();
  fetchProLineups.clear();
}
