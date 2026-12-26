import { CDN, MINUTE, getHeroAbilities, getItems, memoize } from '../sources.mjs';
import { explorer, int, rate } from './common.mjs';
import { highRankSample } from './ranks.mjs';

const buildNote = 'OpenDota 当前补丁公开赛事与个别冠绝排位样本，并非 D2PT 7000+ MMR 全量统计。“第 N 次”是技能升级顺序，不一定等于英雄等级；装备为截至节点至少买过一次的比例，不代表库存。';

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
  const sample = logs.length;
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
  }).filter(log => log.items.size > 0);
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
  const note = [buildNote, `赛事 ${leagueRows.length} 场，冠绝排位 ${highRows.length} 场。逐次加点按该次有效日志计，常见路线只计前 10 次完整的 ${skills.routeSample} 场；装备只计有有效非配方购买记录且打到该时间的对局。`,
    league.status === 'rejected' ? `赛事数据暂不可用：${league.reason.message}。` : '',
    high.status === 'rejected' ? `冠绝排位数据暂不可用：${high.reason.message}。` : '',
    details.status === 'rejected' || items.status === 'rejected' ? 'Valve 局部词表不可用时改用数字 ID 或内部名称。' : ''].filter(Boolean).join(' ');
  return { sample: replays.length, ...skills, ...equipment, note,
    ...(league.status === 'rejected' && high.status === 'rejected' ? { unavailable: true } : {}),
    ...(!replays.length ? { error: '这个英雄在当前补丁暂无可用的技能或购买日志' } : {}) };
}

export function clearBuildCaches() {
  fetchLeagues.clear();
}
