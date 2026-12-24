import { CDN, MINUTE, OD, getHeroAbilities, getItems, memoize, request } from './sources.mjs';

export const RANKS = ['先锋', '卫士', '中军', '统帅', '传奇', '万古流芳', '超凡入圣', '冠绝一世'];
const modeNote = 'OpenDota 公开样本：当前补丁开始后的标准全英雄选择排位，排除低于 10 分钟的对局。';
const averageNote = '先锋至超凡入圣按对局平均勋章分组，不等同于玩家个人勋章。';
const immortalNote = '冠绝一世从 OpenDota 最高对局档抽样，再核对英雄使用者可见的个人冠绝勋章；勋章可能不是开赛时记录，且样本偏小。';
const buildNote = 'OpenDota 当前补丁公开赛事与个别冠绝排位样本，并非 D2PT 7000+ MMR 全量统计。“第 N 次”是技能升级顺序，不一定等于英雄等级；装备为截至节点至少买过一次的比例，不代表库存。';
const publicSampleLimit = 80_000;
const rowsByRank = (rows, rank) => rows.find(r => r.rank === rank);
function isTransientQueryFailure(error) {
  return error?.cause?.name === 'TimeoutError'
    || [400, 408, 500, 502, 503, 504].includes(error?.upstreamStatus);
}

export function rate(count, total) {
  return total > 0 ? Math.round(1000 * count / total) / 10 : null;
}

function int(n, name) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`无效的${name}`);
  return n;
}

async function openDota(path, params = {}) {
  const url = new URL(`${OD}/${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (process.env.OPENDOTA_API_KEY) url.searchParams.set('api_key', process.env.OPENDOTA_API_KEY);
  return request(url, { timeout: 17_000 });
}

async function explorer(sql) {
  const result = await openDota('explorer', { sql: sql.replace(/\s+/g, ' ').trim() });
  if (!Array.isArray(result.rows)) throw new Error('OpenDota Explorer 没有返回统计行');
  return result.rows;
}

function rankedFilter(since) {
  return `start_time >= ${int(since, '补丁时间')} AND start_time <= ${Math.floor(Date.now()/1000)}
    AND lobby_type=7 AND game_mode=22 AND duration>=600 AND num_rank_tier>=1 AND radiant_win IS NOT NULL
    AND cardinality(radiant_team)=5 AND cardinality(dire_team)=5`;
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

const matchDetail = memoize(id => openDota(`matches/${int(id, '比赛 ID')}`), 20 * MINUTE);

// Limit detail requests globally even if multiple browser tabs query simultaneously.
let running = 0;
const queue = [];
function limitedDetail(id) {
  return new Promise((resolve, reject) => {
    queue.push({ id, resolve, reject });
    drain();
  });
}
function drain() {
  while (running < 4 && queue.length) {
    const { id, resolve, reject } = queue.shift();
    running++;
    matchDetail(id).then(resolve, reject).finally(() => { running--; drain(); });
  }
}

const highRankSample = memoize(async key => {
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
  const results = await Promise.allSettled(candidates.map(r => limitedDetail(Number(r.match_id))));
  const matches = results.flatMap(r => r.status === 'fulfilled' && isRankedDetail(r.value, since) ? [r.value] : []);
  const failed = results.length - matches.length;
  if (failed && !matches.length) throw new Error('OpenDota 未返回可核对勋章的排位详情');
  return { players: immortalPlayers(matches, hero), matches: matches.length, failed, limit, bounded };
}, 20 * MINUTE);

export function isRankedDetail(m, since) {
  return Number.isSafeInteger(m.match_id) && m.start_time >= since && m.duration >= 600 && m.lobby_type === 7 &&
    m.game_mode === 22 && typeof m.radiant_win === 'boolean' && Array.isArray(m.players) && m.players.length === 10;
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
  const bounded = aggregates.status === 'fulfilled' && aggregates.value.bounded || top.status === 'fulfilled' && top.value.bounded;
  const sampleNote = bounded ? `OpenDota 全补丁汇总暂时超时，平均勋章与冠绝候选改用最近最多 ${publicSampleLimit.toLocaleString('en-US')} 场公开对局作为候选样本，再按当前补丁与排位条件筛选；这是有限样本，不代表全补丁全量。` : '';
  return { rows, bounded, note: [modeNote, averageNote, immortalNote, sampleNote, top.status === 'fulfilled' ? sampleFootnote(top.value) : '',
    aggregates.status === 'rejected' ? `平均勋章统计暂不可用：${aggregates.reason.message}。` : '',
    top.status === 'rejected' ? `冠绝样本暂不可用：${top.reason.message}。` : ''].filter(Boolean).join(' '),
    ...((aggregates.status === 'rejected' && top.status === 'rejected') ? { error: '暂时无法读取胜率数据' } : {}) };
}

export async function getRankBoard(patch, rank, heroes) {
  const label = RANKS[rank-1];
  if (!label) throw new Error('无效段位');
  let stats;
  let note = `${modeNote} ${averageNote}`;
  let bounded = false;
  if (rank === 8) {
    const sample = await highRankSample(`${patch.since}:0`);
    bounded = sample.bounded;
    const byHero = Map.groupBy(sample.players, r => r.hero_id);
    stats = [...byHero].map(([hero_id, players]) => ({ hero_id, ...sampleCounts(players) }));
    note = `${modeNote} ${immortalNote} ${sampleFootnote(sample)} 榜单是通用抽样，可能与单个英雄的专门抽样不同。`;
  } else {
    const board = await fetchBoardRows(`${patch.since}:${rank}`);
    stats = board.stats;
    bounded = board.bounded;
    if (bounded) note += ' 全补丁汇总暂不可用，榜单按该档最近最多 80,000 场统计。';
  }
  if (bounded && rank === 8) note += ' 全补丁汇总暂不可用，冠绝候选按最近最多 80,000 场公开对局统计。';
  const byId = new Map(stats.map(row => [row.hero_id, row]));
  const rows = heroes.map(hero => ({ hero, ...summarizeCounts(byId.get(hero.id)) }))
    .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || b.picks - a.picks || a.hero.id - b.hero.id);
  return { patch, rank, label, rows, bounded, note };
}

const fetchLeagues = memoize(key => {
  const [since, hero] = key.split(':').map(Number);
  return explorer(`SELECT m.match_id,m.duration,p.ability_upgrades_arr AS skills,to_json(p.purchase_log) AS purchases
    FROM matches m JOIN player_matches p ON p.match_id=m.match_id AND p.hero_id=${int(hero, '英雄 ID')}
    WHERE m.start_time>=${int(since, '补丁时间')} AND m.start_time<=${Math.floor(Date.now()/1000)}
    AND m.duration>=600 AND m.leagueid>0 AND m.game_mode IN (1,2,3,22)
    AND (p.ability_upgrades_arr IS NOT NULL OR p.purchase_log IS NOT NULL)
    ORDER BY m.match_id DESC LIMIT 150`);
}, 20 * MINUTE);

export function abilityLabels(hero) {
  const abilities = [...(hero.abilities || []), ...(hero.facet_abilities || [])];
  const bonusValues = new Map();
  for (const ability of abilities) for (const sv of ability.special_values || []) for (const bonus of sv.bonuses || []) {
    if (Number.isFinite(bonus.value)) bonusValues.set(`${bonus.name}:bonus_${sv.name}`, bonus.value);
  }
  const labels = new Map([[5002, '属性加成']]);
  for (const ability of [...abilities, ...(hero.talents || [])]) {
    if (!ability.name_loc) continue;
    const name = ability.name_loc.replace(/\{s:([^}]+)\}/g, (_, key) =>
      bonusValues.get(`${ability.name}:${key}`) ?? ability.special_values?.find(v => v.name === key)?.values_float?.[0] ?? '数值见官网');
    labels.set(ability.id, name);
  }
  return labels;
}

export function skillStats(replays, labels = new Map()) {
  const tracks = replays.map(r => r.skills).filter(s => Array.isArray(s) && s.some(id => Number.isInteger(id) && id > 0));
  const info = id => ({ id, name: labels.get(id) || `技能 #${id}` });
  const skills = [];
  for (let i = 0; i < Math.min(30, Math.max(0, ...tracks.map(s => s.length))); i++) {
    const counts = new Map();
    let total = 0;
    for (const s of tracks) {
      const id = s[i];
      if (!Number.isInteger(id) || id <= 0) continue;
      counts.set(id, (counts.get(id) || 0) + 1);
      total++;
    }
    if (!total) continue;
    const choices = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([id, count]) => ({ ...info(id), count, rate: rate(count, total) }));
    skills.push({ point: i + 1, total, choices });
  }
  const full = tracks.filter(s => s.length >= 10 && s.slice(0, 10).every(id => Number.isInteger(id) && id > 0));
  const routes = [...Map.groupBy(full, s => s.slice(0, 10).join(','))].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .slice(0, 4).map(([, group]) => ({ count: group.length, rate: rate(group.length, full.length), skills: group[0].slice(0, 10).map(info) }));
  return { skills, routes, skillSample: tracks.length, routeSample: full.length };
}

const nodes = [[0, '开局前'], [600, '10:00'], [1200, '20:00'], [1800, '30:00'], [2400, '40:00'], [Infinity, '整局']];
const upgradedBoots = new Set(['phase_boots', 'power_treads', 'arcane_boots', 'tranquil_boots', 'travel_boots',
  'travel_boots_2', 'guardian_greaves', 'boots_of_bearing']);
const planNote = '根据 OpenDota 当前补丁购买日志计算，不是 Dota2ProTracker 统计。以 Valve 目录标记的后期装备和升级鞋作为候选。核心展示同一场内最常出现的开局后前 1–3 件候选装备顺序，优先展示至少出现两次的较长路线；情境装备是未列入核心的其他常见购入，不代表专门针对某个敌方阵容。两个比例都以有有效购买记录的场次为分母。';

function describeItem(key, names) {
  return { key, name: names.get(key) || key, image: `${CDN}/items/${key}.png` };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function equipmentPlans(logs, officialItems, labels) {
  const qualified = new Set(officialItems.flatMap(item => {
    const key = item.name.replace(/^item_/, '');
    return (item.is_lategame_suggested || upgradedBoots.has(key)) && !item.is_innate && !(item.neutral_item_tier >= 0) ? [key] : [];
  }));
  const sample = logs.filter(log => log.items.size > 0).length;
  if (!qualified.size) return { sample, core: null, situational: [], note: 'Valve 装备词表当前不可用，暂不能识别核心路线和情境装备。' };
  if (!sample) return { sample, core: null, situational: [], note: planNote };
  const ordered = logs.map(log => [...log.items].filter(([key, time]) => qualified.has(key) && time >= 0)
    .sort((a, b) => a[1] - b[1]));
  let core = null;
  for (const len of [3, 2, 1]) {
    const withPrefix = ordered.filter(items => items.length >= len);
    const paths = [...Map.groupBy(withPrefix, items => items.slice(0, len).map(([key]) => key).join(','))]
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
    const mostCommon = paths[0]?.[1];
    if (!mostCommon || (len > 1 && mostCommon.length < Math.min(2, sample))) continue;
    const count = mostCommon.length;
    const steps = mostCommon[0].slice(0, len).map(([key], index) => ({
      ...describeItem(key, labels), median: median(mostCommon.map(items => items[index][1])),
    }));
    core = { sample, count, rate: rate(count, sample), steps };
    break;
  }
  const alternatives = new Map();
  const inCore = new Set(core?.steps.map(item => item.key));
  for (const items of ordered) for (const [key, time] of items) {
    if (inCore.has(key)) continue;
    if (!alternatives.has(key)) alternatives.set(key, []);
    alternatives.get(key).push(time);
  }
  const situational = [...alternatives].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .slice(0, 8).map(([key, times]) => ({ ...describeItem(key, labels), count: times.length,
      rate: rate(times.length, sample), median: median(times) }));
  return { sample, core, situational, note: planNote };
}

export function itemStats(replays, officialItems = []) {
  const labels = new Map(officialItems.map(item => [item.name.replace(/^item_/, ''), item.name_loc]));
  const logs = replays.filter(r => Number.isFinite(r.duration) && Array.isArray(r.purchases)).map(r => {
    const items = new Map();
    for (const e of r.purchases) {
      if (!e || typeof e.key !== 'string' || !Number.isFinite(e.time) || e.time > r.duration) continue;
      const key = e.key.replace(/^item_/, '');
      if (!/^[a-z0-9_]+$/.test(key) || key.startsWith('recipe_')) continue;
      items.set(key, Math.min(items.get(key) ?? Infinity, e.time));
    }
    return { duration: r.duration, items };
  });
  const items = nodes.map(([end, label]) => {
    const eligible = logs.filter(r => end === Infinity || r.duration >= end);
    const times = new Map();
    for (const r of eligible) for (const [key, time] of r.items) {
      if (end === 0 ? time >= 0 : time > end) continue;
      if (!times.has(key)) times.set(key, []);
      times.get(key).push(time);
    }
    const items = [...times].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])).map(([key, found]) => ({
      ...describeItem(key, labels), median: median(found), count: found.length, rate: rate(found.length, eligible.length),
    }));
    return { label, total: eligible.length, items };
  });
  return { items, purchaseSample: logs.length, equipmentPlans: equipmentPlans(logs, officialItems, labels) };
}

export function clearStatsCaches() {
  for (const get of [fetchRankRows, fetchBoardRows, fetchLineupCounts, fetchProLineups, highRankSample, matchDetail, fetchLeagues]) get.clear();
}

export async function getBuilds(patch, hero) {
  const key = `${patch.since}:${hero.id}`;
  const [league, high, details, items] = await Promise.allSettled([
    fetchLeagues(key), highRankSample(key), getHeroAbilities(hero.id), getItems(),
  ]);
  const leagueRows = league.status === 'fulfilled' ? league.value : [];
  const highRows = high.status === 'fulfilled' ? high.value.players : [];
  const replays = [...new Map([...highRows, ...leagueRows].map(row => [row.match_id, row])).values()]
    .filter(row => Array.isArray(row.skills) || Array.isArray(row.purchases));
  const skills = skillStats(replays, details.status === 'fulfilled' ? abilityLabels(details.value) : undefined);
  const equipment = itemStats(replays, items.status === 'fulfilled' ? items.value : undefined);
  const note = [buildNote, `赛事 ${leagueRows.length} 场，冠绝排位 ${highRows.length} 场。逐次加点按该次有效日志计，常见路线只计前 10 次完整的 ${skills.routeSample} 场；装备只计有购买日志且打到该时间的对局。`,
    league.status === 'rejected' ? `赛事数据暂不可用：${league.reason.message}。` : '',
    high.status === 'rejected' ? `冠绝排位数据暂不可用：${high.reason.message}。` : '',
    details.status === 'rejected' || items.status === 'rejected' ? 'Valve 局部词表不可用时改用数字 ID 或内部名称。' : ''].filter(Boolean).join(' ');
  return { sample: replays.length, ...skills, ...equipment, note,
    ...(league.status === 'rejected' && high.status === 'rejected' ? { unavailable: true } : {}),
    ...(!replays.length ? { error: '这个英雄在当前补丁暂无可用的技能或购买日志' } : {}) };
}
