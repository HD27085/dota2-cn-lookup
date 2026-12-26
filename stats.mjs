import { clearRankCaches } from './stats/ranks.mjs';
import { clearBuildCaches } from './stats/builds.mjs';
import { clearLineupCaches } from './stats/lineup.mjs';

export { RANKS, rate } from './stats/common.mjs';
export { getHeroRanks, getRankBoard, isRankedDetail, immortalPlayers } from './stats/ranks.mjs';
export { abilityLabels, getBuilds, itemStats, skillStats } from './stats/builds.mjs';
export { getLineupStats } from './stats/lineup.mjs';

export function clearStatsCaches() {
  clearRankCaches();
  clearBuildCaches();
  clearLineupCaches();
}
