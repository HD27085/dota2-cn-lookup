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

const aliases = {
  1: ['AM'], 5: ['冰女'], 6: ['小黑', '黑弓'], 7: ['牛头', '小牛', '神牛', 'ES'], 8: ['剑圣', 'JUGG'],
  9: ['月女', '白虎'], 10: ['水人', 'MORPH'], 11: ['SF', '奈文摩尔'], 12: ['猴子', '幻长', 'PL'],
  14: ['屠夫'], 15: ['电魂'], 17: ['蓝猫', '电猫', '蓝色风暴'], 20: ['VS'], 21: ['风行', 'WR'],
  23: ['船长'], 25: ['火女'], 26: ['恶魔巫师'], 27: ['小Y'], 28: ['大鱼', '大鱼人'], 29: ['潮汐'],
  32: ['隐刺'], 34: ['TK'], 35: ['火枪', '矮人狙击手'], 36: ['NEC', '死灵法师'], 39: ['女王', 'QOP'],
  40: ['剧毒'], 41: ['虚空', 'JB脸', 'FV'], 42: ['骷髅王', 'WK'], 43: ['DP'], 44: ['PA'], 45: ['骨法'],
  46: ['TA'], 47: ['毒龙'], 48: ['月骑'], 49: ['龙骑', 'DK'], 51: ['发条'], 52: ['老鹿'], 53: ['先知', 'NP'],
  54: ['小狗'], 55: ['黑贤', 'DS'], 56: ['小骷髅', '骨弓'], 57: ['全能'], 58: ['小鹿'], 59: ['神灵武士', '神灵'],
  60: ['夜魔'], 61: ['蜘蛛'], 62: ['赏金', 'BH'], 63: ['蚂蚁'], 64: ['双头龙'], 65: ['蝙蝠'], 66: ['圣骑士'],
  67: ['UG'], 68: ['冰魂', 'AA'], 69: ['末日'], 71: ['白牛'], 72: ['飞机'], 73: ['炼金'], 74: ['卡尔', '召唤师'],
  75: ['沉默'], 76: ['黑鸟', 'OD'], 78: ['熊猫'], 79: ['毒狗', 'SD'], 80: ['德鲁伊'], 81: ['混沌', 'CK'],
  82: ['地卜师'], 83: ['大树'], 84: ['蓝胖'], 85: ['尸王'], 87: ['萨尔'], 88: ['小强', 'NA'], 89: ['小娜迦'],
  90: ['光法', 'KOTL'], 91: ['小精灵'], 92: ['死灵飞龙'], 93: ['小鱼', '小鱼人'], 94: ['大娜迦', '一姐'],
  95: ['巨魔'], 96: ['人马'], 97: ['猛犸'], 99: ['刚背', '刚背兽', 'BB'], 100: ['海民'], 101: ['天怒'],
  102: ['死骑'], 103: ['大牛', '牛头人酋长'], 104: ['军团', 'LC'], 105: ['炸弹人'], 106: ['火猫'],
  107: ['土猫', '绿猫'], 108: ['大屁股'], 109: ['TB'], 112: ['冰龙', 'WW'], 113: ['电狗'], 114: ['大圣', 'MK'],
  119: ['花仙子'], 120: ['滚滚', '穿山甲'], 121: ['墨客'], 123: ['松鼠'], 126: ['紫猫'], 128: ['奶奶'],
  129: ['玛尔斯', '马尔斯'], 131: ['马戏团'], 135: ['晨星', '锤妹'], 137: ['兽', '原始野兽'], 138: ['琼英', '女枪'],
};

function normalize(text) {
  return String(text).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

export function findHeroes(heroes, query) {
  const key = normalize(query);
  if (!key) return { exact: [], suggestions: [] };
  const all = heroes.map(hero => ({ hero, keys: [hero.zh, hero.en, hero.slug, hero.id, ...hero.aliases].map(normalize) }));
  return {
    exact: all.filter(entry => entry.keys.includes(key)).map(entry => entry.hero),
    suggestions: all.filter(entry => entry.keys.some(k => k.includes(key))).map(entry => entry.hero).slice(0, 10),
  };
}

export const getHeroes = memoize(async () => {
  const data = await request(`${VALVE}/datafeed/herolist?${SCHINESE}`);
  const list = data.result?.data?.heroes;
  if (!Array.isArray(list) || !list.length) throw new Error('Valve 未返回英雄列表');
  return list.map(h => ({ id: h.id, zh: h.name_loc, en: h.name_english_loc, slug: h.name.replace(/^npc_dota_hero_/, ''), aliases: aliases[h.id] || [] }));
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
