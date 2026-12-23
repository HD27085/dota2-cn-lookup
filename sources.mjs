import { aliasesByHeroId } from './hero-aliases.mjs';

export const VALVE = 'https://www.dota2.com';
export const D2PT = 'https://dota2protracker.com';
export const OD = 'https://api.opendota.com/api';
export const CDN = 'https://cdn.cloudflare.steamstatic.com/apps/dota2/images/dota_react';
export const SCHINESE = 'language=schinese';
export const MINUTE = 60_000;

export async function request(url, { json = true, timeout = 18_000 } = {}) {
  const source = new URL(url).hostname;
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(timeout), headers: { Accept: json ? 'application/json' : 'text/html' } });
  } catch (error) {
    throw new Error(`${source}：${error.name === 'TimeoutError' ? '请求超时' : '网络连接失败'}`, { cause: error });
  }
  if (!response.ok) {
    const error = new Error(`${source}：HTTP ${response.status}${response.status === 429 ? '（请求频率受限，请稍后再试）' : ''}`);
    error.upstreamStatus = response.status;
    throw error;
  }
  try {
    return await (json ? response.json() : response.text());
  } catch (error) {
    throw new Error(`${source}：返回的数据无法读取`, { cause: error });
  }
}

export function memoize(load, ttl) {
  const entries = new Map();
  const get = (key = '') => {
    const previous = entries.get(key);
    if (previous && (previous.pending || previous.expires > Date.now())) return previous.promise;
    // Keep completed entries small for a long-lived local server.
    for (const [k, entry] of entries) if (!entry.pending && entry.expires <= Date.now()) entries.delete(k);
    const entry = { pending: true };
    entry.promise = Promise.resolve().then(() => load(key)).then(result => {
      entry.pending = false;
      entry.expires = Date.now() + ttl;
      return result;
    }, error => {
      if (entries.get(key) === entry) entries.delete(key);
      throw error;
    });
    entries.set(key, entry);
    return entry.promise;
  };
  get.clear = () => entries.clear();
  return get;
}

export function latestPatch({ patches }, now = Date.now() / 1000) {
  const current = patches?.filter(p => /^\d+\.\d+[a-z]?$/.test(p.patch_number) && Number.isSafeInteger(p.patch_timestamp) && p.patch_timestamp <= now)
    .sort((a, b) => b.patch_timestamp - a.patch_timestamp || b.patch_number.localeCompare(a.patch_number, 'en', { numeric: true }))[0];
  if (!current) throw new Error('Valve 没有返回有效的已发布版本');
  return { name: current.patch_number, since: current.patch_timestamp, url: `${VALVE}/patches/${current.patch_number}?l=schinese` };
}

export function chooseCutoff(patch, news = [], now = Date.now() / 1000) {
  const escaped = patch.name.replace('.', '\\.');
  const version = new RegExp(`(^|[^a-z0-9.])${escaped}(?![a-z0-9.])`, 'i');
  const announcement = news.filter(n => typeof n.title === 'string' && /\b(?:gameplay|patch)\b/i.test(n.title) && version.test(n.title) &&
    Number.isSafeInteger(n.date) && n.date >= patch.since && n.date <= Math.min(now, patch.since + 3 * 86_400)).sort((a, b) => a.date - b.date)[0];
  return announcement ? { ...patch, since: announcement.date, conservative: false } : { ...patch, since: patch.since + 86_400, conservative: true };
}

export const getPatch = memoize(async () => {
  const [data, steam] = await Promise.all([
    request(`${VALVE}/datafeed/patchnoteslist?${SCHINESE}`),
    request('https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=570&count=25&maxlength=1&feeds=steam_community_announcements', { timeout: 4500 }).catch(() => null),
  ]);
  return chooseCutoff(latestPatch(data), steam?.appnews?.newsitems);
}, 5 * MINUTE);

function normalizeHeroName(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '').replace(/^npcdotahero/, '');
}

const preparedHeroes = new WeakMap();
export function findHeroes(heroes, query) {
  const key = normalizeHeroName(query);
  if (!key) return { exact: [], suggestions: [] };
  if (/^\d+$/.test(key)) return { exact: heroes.filter(hero => String(hero.id) === key), suggestions: [] };
  // Cache the normalized searchable names per catalogue instance. getHeroes returns
  // a stable memoized array, so normal searches no longer normalize 800+ aliases each time.
  let indexed = preparedHeroes.get(heroes);
  if (!indexed) {
    indexed = heroes.map(hero => ({ hero, names: [hero.zh, hero.en, hero.slug].map(name => ({ key: normalizeHeroName(name), alias: false })),
      aliases: (hero.aliases ?? []).map(name => ({ key: normalizeHeroName(name), alias: true })) }));
    preparedHeroes.set(heroes, indexed);
  }
  const score = ({ key: name, alias }) => ((name === key ? 0 : name.startsWith(key) ? 2 : name.includes(key) ? 4 : Infinity) + Number(alias));
  const ranked = indexed.map(entry => ({ hero: entry.hero, score: Math.min(...entry.names.map(score), ...entry.aliases.map(score)) }))
    .filter(entry => Number.isFinite(entry.score)).sort((a, b) => a.score - b.score || a.hero.id - b.hero.id);
  const top = ranked[0]?.score;
  return { exact: top <= 1 ? ranked.filter(entry => entry.score === top).map(entry => entry.hero) : [],
    suggestions: ranked.slice(0, 10).map(entry => entry.hero) };
}

export const getHeroes = memoize(async () => {
  const data = await request(`${VALVE}/datafeed/herolist?${SCHINESE}`);
  const list = data.result?.data?.heroes;
  if (!Array.isArray(list) || !list.length) throw new Error('Valve 未返回英雄列表');
  return list.map(h => {
    const slug = h.name.replace(/^npc_dota_hero_/, '');
    const seen = new Set(['', ...[h.name_loc, h.name_english_loc, slug].map(normalizeHeroName)]);
    const aliases = (aliasesByHeroId[h.id] ?? []).filter(alias => {
      const key = normalizeHeroName(alias);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { id: h.id, zh: h.name_loc, en: h.name_english_loc, slug, aliases };
  });
}, 60 * MINUTE);

export const getItems = memoize(async () => {
  const data = await request(`${VALVE}/datafeed/itemlist?${SCHINESE}`);
  const list = data.result?.data?.itemabilities;
  if (!Array.isArray(list) || !list.length) throw new Error('Valve 未返回装备列表');
  return list;
}, 60 * MINUTE);

export const getHeroAbilities = memoize(async id => {
  const data = await request(`${VALVE}/datafeed/herodata?${SCHINESE}&hero_id=${id}`);
  const hero = data.result?.data?.heroes?.[0];
  if (!hero) throw new Error('Valve 未返回技能列表');
  return hero;
}, 60 * MINUTE);

export function clearMetadataCaches() {
  for (const get of [getPatch, getHeroes, getItems, getHeroAbilities]) get.clear();
}
