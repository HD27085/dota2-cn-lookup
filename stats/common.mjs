import { OD, request } from '../sources.mjs';

export const RANKS = ['先锋', '卫士', '中军', '统帅', '传奇', '万古流芳', '超凡入圣', '冠绝一世'];
export const modeNote = 'OpenDota 公开样本：当前补丁开始后的标准全英雄选择排位，排除低于 10 分钟的对局。';
export const averageNote = '先锋至超凡入圣按对局平均勋章分组，不等同于玩家个人勋章。';

export function rate(count, total) {
  return total > 0 ? Math.round(1000 * count / total) / 10 : null;
}

export function int(n, name) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`无效的${name}`);
  return n;
}

export async function openDota(path, params = {}) {
  const url = new URL(`${OD}/${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (process.env.OPENDOTA_API_KEY) url.searchParams.set('api_key', process.env.OPENDOTA_API_KEY);
  return request(url, { timeout: 17_000 });
}

export async function explorer(sql) {
  const result = await openDota('explorer', { sql: sql.replace(/\s+/g, ' ').trim() });
  if (!Array.isArray(result.rows)) throw new Error('OpenDota Explorer 没有返回统计行');
  return result.rows;
}

export function rankedFilter(since) {
  return `start_time >= ${int(since, '补丁时间')} AND start_time <= ${Math.floor(Date.now()/1000)}
    AND lobby_type=7 AND game_mode=22 AND duration>=600 AND num_rank_tier>=1 AND radiant_win IS NOT NULL
    AND cardinality(radiant_team)=5 AND cardinality(dire_team)=5`;
}
