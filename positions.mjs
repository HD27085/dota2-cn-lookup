// OpenDota lane_role describes the predominant lane, not a queued role.
// Keep only clear early-game farm/laning patterns; never infer from hero identity,
// final gold, match result, or seat order. Unusual lanes are left unclassified.
function earlyFarm(player) {
  if (![player.times, player.lh_t, player.gold_t].every(Array.isArray)) return null;
  const five = player.times.indexOf(300);
  const ten = player.times.indexOf(600);
  if (five < 0 || ten <= five) return null;
  const [lh5, lh10, gold5, gold10] = [player.lh_t[five], player.lh_t[ten], player.gold_t[five], player.gold_t[ten]];
  if (![lh5, lh10, gold5, gold10].every(n => Number.isInteger(n) && n >= 0) || lh10 < lh5 || gold10 < gold5 || gold10 === 0) return null;
  return { hero: player.hero_id, lane: player.lane_role, roaming: player.is_roaming === true, lh5, lh10, gold10 };
}

function inferTeam(players) {
  const classified = new Map();
  if (players.length !== 5) return classified;
  const farm = players.map(earlyFarm);
  if (farm.some(p => !p || ![1, 2, 3, 4].includes(p.lane))) return classified;
  const lhFourth = [...farm].sort((a, b) => b.lh10 - a.lh10)[3].lh10;
  const cores = new Map();
  for (const lane of [1, 2, 3]) {
    const [lead, second] = farm.filter(p => p.lane === lane).sort((a, b) => b.lh10 - a.lh10);
    if (!lead || lead.roaming || lead.lh5 < 8 || lead.lh10 < 18 || lead.lh10 <= lhFourth ||
        (second && (lead.lh5 - second.lh5 < 3 || lead.lh10 - second.lh10 < 8 || lead.gold10 - second.gold10 < 250))) continue;
    cores.set(lane, lead);
    classified.set(lead.hero, lane);
  }
  // Only distinguish 4 from 5 when each low-farm player clearly accompanies
  // a different side-lane core and all three core assignments are present.
  const supports = farm.filter(p => !classified.has(p.hero));
  if (cores.size === 3 && new Set(supports.map(p => p.lane)).size === 2 &&
      supports.every(p => !p.roaming && [1, 3].includes(p.lane) && p.lh10 <= 18 && p.lh10 <= cores.get(p.lane).lh10 * 0.6)) {
    for (const p of supports) classified.set(p.hero, p.lane === 1 ? 5 : 4);
  }
  return classified;
}

export function inferMatchPositions(players) {
  const radiant = [], dire = [], heroes = new Set(), slots = new Set();
  if (!Array.isArray(players) || players.length !== 10) return null;
  for (const player of players) {
    const slot = player?.player_slot;
    const hero = player?.hero_id;
    if (!Number.isInteger(slot) || !((slot >= 0 && slot <= 4) || (slot >= 128 && slot <= 132)) || slots.has(slot) ||
        !Number.isSafeInteger(hero) || hero <= 0 || heroes.has(hero)) return null;
    slots.add(slot);
    heroes.add(hero);
    (slot < 128 ? radiant : dire).push(player);
  }
  return { radiant: inferTeam(radiant), dire: inferTeam(dire) };
}
