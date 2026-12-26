import { MINUTE, memoize } from '../sources.mjs';
import { scheduleDetail } from '../scheduler.mjs';
import { RANKS, modeNote, averageNote, explorer, int, openDota, rankedFilter, rate } from './common.mjs';

const immortalNote = '冠绝一世从 OpenDota 最高对局档抽样，再核对英雄使用者可见的个人冠绝勋章；勋章可能不是开赛时记录，且样本偏小。';
const publicSampleLimit = 80_000;
const rowsByRank = (rows, rank) => rows.find(r => r.rank === rank);
function isTransientQueryFailure(error) {
  return error?.cause?.name === 'TimeoutError'
    || error?.queryTimeout === true
    || [408, 500, 502, 503, 504].includes(error?.upstreamStatus);
}

const fetchRankRows = memoize(key => {
  const [since, hero] = key.split(':').map(Number);
  const id = int(hero, '英雄 ID');
  const full = `SELECT floor(avg_rank_tier/10)::int AS rank, count(*)::int AS picks,
    count(*) FILTER (WHERE (${id}=ANY(radiant_team))=radiant_win)::int AS wins
    FROM public_matches WHERE ${rankedFilter(since)} AND avg_rank_tier>=10 AND avg_rank_tier<80
    AND (${id}=ANY(radiant_team) OR ${id}=ANY(dire_team)) GROUP BY 1 ORDER BY 1`;
  const bounded = `SELECT floor(avg_rank_tier/10)::int AS rank, count(*)::int AS picks,
    count(*) FILTER (WHERE (${id}=ANY(radiant_team))=radiant_win)::int AS wins
    FROM (SELECT match_id,start_time,duration,lobby_type,game_mode,radiant_win,radiant_team,dire_team,avg_rank_tier,num_rank_tier FROM public_matches
      ORDER BY match_id DESC LIMIT ${publicSampleLimit}) samples
    WHERE ${rankedFilter(since)} AND avg_rank_tier>=10 AND avg_rank_tier<80 AND (${id}=ANY(radiant_team) OR ${id}=ANY(dire_team))
    GROUP BY 1 ORDER BY 1`;
  return (async () => {
    try {
      return { rows: await explorer(full), bounded: false };
    } catch (error) {
      if (!isTransientQueryFailure(error)) throw error;
      // OpenDota can time out on the full-patch aggregate. Fall back to a bounded
      // window without dropping the patch/ranked filters, and label it as a sample.
      return { rows: await explorer(bounded), bounded: true };
    }
  })();
}, 12 * MINUTE);

const fetchBoardRows = memoize(async key => {
  const [since, rank] = key.split(':').map(Number);
  if (!Number.isInteger(rank) || rank < 1 || rank > 7) throw new Error('无效段位');
  const matches = `SELECT radiant_team,dire_team,radiant_win FROM public_matches
    WHERE ${rankedFilter(since)} AND avg_rank_tier>=${rank*10} AND avg_rank_tier<${(rank+1)*10}`;
  const query = source => `SELECT hero_id,count(*)::int AS picks,count(*) FILTER(WHERE (slot<=5)=radiant_win)::int AS wins
    FROM (${source}) samples CROSS JOIN LATERAL unnest(radiant_team||dire_team) WITH ORDINALITY AS p(hero_id,slot)
    WHERE hero_id>0 GROUP BY 1`;
  try {
    return { stats: await explorer(query(matches)), bounded: false };
  } catch (error) {
    if (!isTransientQueryFailure(error)) throw error;
    const bounded = `SELECT match_id,start_time,duration,lobby_type,game_mode,radiant_team,dire_team,radiant_win,avg_rank_tier,num_rank_tier FROM public_matches
      ORDER BY match_id DESC LIMIT ${publicSampleLimit}`;
    const stats = await explorer(query(`SELECT match_id,start_time,duration,lobby_type,game_mode,radiant_team,dire_team,radiant_win,avg_rank_tier,num_rank_tier FROM (${bounded}) public_matches
      WHERE ${rankedFilter(since)} AND avg_rank_tier>=${rank*10} AND avg_rank_tier<${(rank+1)*10}`));
    return { stats, bounded: true };
  }
}, 12 * MINUTE);

const matchDetail = memoize(id => scheduleDetail(async () => {
  const match = await openDota(`matches/${int(id, '比赛 ID')}`);
  // Reject before memoization so a malformed response can be fetched again.
  if (match?.match_id !== id || !isRankedDetail(match, 0)) throw new Error('排位详情与候选比赛不符');
  return match;
}), 20 * MINUTE);

export const highRankSample = memoize(async key => {
  const [since, hero] = key.split(':').map(Number);
  const limit = hero ? 12 : 24;
  if (hero) int(hero, '英雄 ID');
  const heroFilter = hero ? `AND (${hero}=ANY(radiant_team) OR ${hero}=ANY(dire_team))` : '';
  let candidates, bounded = false;
  try {
    candidates = await explorer(`SELECT match_id FROM public_matches WHERE ${rankedFilter(since)} AND avg_rank_tier>=75
      ${heroFilter} ORDER BY match_id DESC LIMIT ${limit}`);
  } catch (error) {
    if (!isTransientQueryFailure(error)) throw error;
    bounded = true;
    candidates = await explorer(`SELECT match_id FROM (SELECT match_id,start_time,duration,lobby_type,game_mode,radiant_win,radiant_team,dire_team,avg_rank_tier,num_rank_tier FROM public_matches
      ORDER BY match_id DESC LIMIT ${publicSampleLimit}) samples WHERE ${rankedFilter(since)} AND avg_rank_tier>=75
      ${heroFilter} ORDER BY match_id DESC LIMIT ${limit}`);
  }
  const ids = new Set(candidates.slice(0, limit).map(row => Number(row?.match_id)));
  const results = await Promise.allSettled([...ids].map(matchDetail));
  const matches = results.flatMap(r => r.status === 'fulfilled' && r.value.start_time >= since &&
    (!hero || r.value.players.some(p => p.hero_id === hero)) ? [r.value] : []);
  const failed = results.length - matches.length;
  if (failed && !matches.length) throw new Error('OpenDota 未返回可核对勋章的排位详情');
  const retryAfterMs = Math.max(0, ...results.map(r => r.reason?.retryAfterMs ?? 0));
  return { players: immortalPlayers(matches, hero), matches: matches.length, failed, limit, bounded, retryAfterMs };
}, sample => sample.failed ? Math.max(MINUTE, sample.retryAfterMs) : 20 * MINUTE);

export function isRankedDetail(m, since) {
  if (!Number.isSafeInteger(m?.match_id) || m.match_id <= 0 || !Number.isSafeInteger(m.start_time) || m.start_time < since ||
      m.start_time > Date.now() / 1000 || !Number.isFinite(m.duration) || m.duration < 600 || m.lobby_type !== 7 ||
      m.game_mode !== 22 || typeof m.radiant_win !== 'boolean' || !Array.isArray(m.players) || m.players.length !== 10) return false;
  const slots = new Set([0, 1, 2, 3, 4, 128, 129, 130, 131, 132]);
  const heroes = new Set();
  for (const player of m.players) {
    if (!slots.delete(player?.player_slot) || !Number.isSafeInteger(player.hero_id) || player.hero_id <= 0) return false;
    heroes.add(player.hero_id);
  }
  return heroes.size === 10;
}

export function immortalPlayers(matches, hero = 0) {
  return matches.flatMap(m => m.players.filter(p => Number.isInteger(p.rank_tier) && p.rank_tier >= 80 && p.rank_tier < 90 &&
    (!hero || p.hero_id === hero) && Number.isInteger(p.player_slot)).map(p => ({
    hero_id: p.hero_id, won: (p.player_slot < 128) === m.radiant_win,
    match_id: m.match_id, duration: m.duration, skills: p.ability_upgrades_arr, purchases: p.purchase_log,
  })));
}

function summarizeCounts(rows) {
  return rows && rows.picks > 0 ? { picks: rows.picks, wins: rows.wins, rate: rate(rows.wins, rows.picks) } : { picks: 0, wins: null, rate: null };
}
function sampleCounts(players) {
  return { picks: players.length, wins: players.filter(p => p.won).length };
}
function coverageOf({ matches, failed, limit }) {
  return { matches, failed, limit };
}
function sampleFootnote(sample) {
  return `实际核对 ${sample.matches} 场候选排位（最多 ${sample.limit} 场）${sample.failed ? `，另有 ${sample.failed} 场请求失败或校验未通过` : ''}。`;
}

export async function getHeroRanks(patch, hero) {
  const key = `${patch.since}:${hero.id}`;
  const [aggregates, top] = await Promise.allSettled([fetchRankRows(key), highRankSample(key)]);
  const topCounts = top.status === 'fulfilled' ? sampleCounts(top.value.players) : null;
  const rows = RANKS.map((label, idx) => {
    const rank = idx + 1;
    const aggregate = aggregates.status === 'fulfilled' ? aggregates.value : null;
    const data = rank === 8 ? topCounts : aggregate ? rowsByRank(aggregate.rows, rank) : null;
    const unknown = rank === 8 ? top.status === 'rejected' : aggregates.status === 'rejected';
    return { rank, label, ...summarizeCounts(data), ...(unknown ? { picks: null } : {}) };
  });
  const aggregateBounded = aggregates.status === 'fulfilled' && aggregates.value.bounded;
  const immortalBounded = top.status === 'fulfilled' && top.value.bounded;
  const bounded = aggregateBounded || immortalBounded;
  const scope = [aggregateBounded && '平均勋章统计', immortalBounded && '冠绝候选'].filter(Boolean).join('与');
  const sampleNote = bounded ? boundedNote(scope) : '';
  const coverage = top.status === 'fulfilled' ? coverageOf(top.value) : null;
  return { rows, bounded, aggregateBounded, immortalBounded, coverage,
    note: [modeNote, averageNote, immortalNote, sampleNote, coverage ? sampleFootnote(coverage) : '',
    aggregates.status === 'rejected' ? `平均勋章统计暂不可用：${aggregates.reason.message}。` : '',
    top.status === 'rejected' ? `冠绝样本暂不可用：${top.reason.message}。` : ''].filter(Boolean).join(' '),
    ...((aggregates.status === 'rejected' && top.status === 'rejected') ? { error: '暂时无法读取胜率数据' } : {}) };
}

function boundedNote(scope) {
  return `${scope}使用有限样本：先取最近最多 ${publicSampleLimit.toLocaleString('en-US')} 场公开对局，再按当前补丁、排位条件及勋章筛选，不代表全补丁全量。`;
}

export async function getRankBoard(patch, rank, heroes) {
  const label = RANKS[rank-1];
  if (!label) throw new Error('无效段位');
  let stats;
  let coverage = null;
  let note = `${modeNote} ${averageNote}`;
  let bounded = false;
  if (rank === 8) {
    const sample = await highRankSample(`${patch.since}:0`);
    coverage = coverageOf(sample);
    bounded = sample.bounded;
    const byHero = Map.groupBy(sample.players, r => r.hero_id);
    stats = [...byHero].map(([hero_id, players]) => ({ hero_id, ...sampleCounts(players) }));
    note = `${modeNote} ${immortalNote} ${sampleFootnote(sample)} 榜单是通用抽样，可能与单个英雄的专门抽样不同。`;
  } else {
    const board = await fetchBoardRows(`${patch.since}:${rank}`);
    stats = board.stats;
    bounded = board.bounded;
  }
  if (bounded) note += ` ${boundedNote(rank === 8 ? '冠绝候选' : '该段位榜单')}`;
  const byId = new Map(stats.map(row => [row.hero_id, row]));
  const rows = heroes.map(hero => ({ hero, ...summarizeCounts(byId.get(hero.id)) }))
    .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || b.picks - a.picks || a.hero.id - b.hero.id);
  return { patch, rank, label, rows, bounded, coverage, note };
}

export function clearRankCaches() {
  for (const get of [fetchRankRows, fetchBoardRows, highRankSample, matchDetail]) get.clear();
}
