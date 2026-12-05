import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { makeServer } from './dota.mjs';
import { clearMetadataCaches } from './sources.mjs';
import { clearStatsCaches } from './stats.mjs';

const r = [61, 2, 5, 6, 7], d = [80, 8, 9, 10, 11];
const heroIds = [...r, ...d];
const game = (id, start, won, radiant=r, dire=d, leagueid=501, tier='professional', extra={}) => ({
  match_id: id, start_time: start, radiant_win: won, radiant_team: radiant, dire_team: dire,
  leagueid, league: `Fixture ${leagueid}`, tier, mode: 2, duration: 1500, ...extra,
});

test('职业阵容：仅当前补丁的职业/顶级联赛，英雄阵营交集、缓存与刷新', async t => {
  clearMetadataCaches(); clearStatsCaches();
  t.after(() => { clearMetadataCaches(); clearStatsCaches(); });
  const actualFetch = globalThis.fetch;
  let newPatch = false, fail = false, malformed = false, sourceCalls = 0;
  const checkRows = [game(2001,151000,true),game(2002,152000,false,r.toReversed(),d,502,'premium'),
    game(2003,153000,false,d,r),game(2004,129999,true),game(2005,151000,true,r,d,503,'amateur'),
    game(2006,151000,true,r,d,504,'excluded'),game(2007,151000,true,r,d,505,null),
    game(2008,151000,true,r,d,501,'professional',{mode:22}),game(2009,151000,true,r,d,501,'professional',{duration:599}),
    game(2010,151000,true,r.slice(1)),game(2011,Number.MAX_SAFE_INTEGER,false),game(2012,151000,null),
    game(2013,151000,false,[61,61,2,5,6]),game(2020,230000,false)];
  t.mock.method(globalThis,'fetch',async input=>{
    const url = new URL(input);
    if (url.pathname.endsWith('herolist')) return Response.json({ result: { data: { heroes: heroIds.map(id => ({ id, name:`npc_dota_hero_h${id}`,name_loc:`测试英雄${id}`,name_english_loc:`Hero ${id}` })) } } });
    if (url.pathname.endsWith('patchnoteslist')) return Response.json({ patches:[{patch_number:newPatch?'7.41a':'7.41',patch_timestamp:newPatch?200000:100000}] });
    if (url.hostname==='api.steampowered.com') return Response.json({ appnews:{newsitems:[{title:`${newPatch?'7.41a':'7.41'} Gameplay Patch`,date:newPatch?220000:130000}]} });
    assert.equal(url.pathname,'/api/explorer'); sourceCalls++;
    const sql=url.searchParams.get('sql');
    assert.match(sql,/FROM matches m JOIN leagues l ON l.leagueid=m.leagueid JOIN player_matches p ON p.match_id=m.match_id/);
    assert.match(sql,/m.duration>=600 AND m.game_mode=2 AND l.tier IN \('professional','premium'\) AND m.radiant_win IS NOT NULL/);
    assert.match(sql,/p.player_slot BETWEEN 0 AND 4\) AS radiant_team/);
    assert.match(sql,/p.player_slot BETWEEN 128 AND 132\) AS dire_team/);
    assert.match(sql,/HAVING array_agg\(p.player_slot::int ORDER BY p.player_slot\) = ARRAY\[0,1,2,3,4,128,129,130,131,132\] AND count\(DISTINCT p.hero_id\) FILTER \(WHERE p.hero_id>0\)=10/);
    assert.doesNotMatch(sql,/public_matches|avg_rank_tier/);
    const since=Number(sql.match(/m.start_time >= (\d+)/)?.[1]);
    const until=Number(sql.match(/m.start_time <= (\d+)/)?.[1]);
    assert.equal(since,newPatch?220000:130000); assert.ok(until>since);
    if (fail) return Response.json({}, {status:503});
    if (malformed) return Response.json({rows:[game(999,230000,false,r.slice(1))]});
    const rows=checkRows.filter(x=>x.start_time>=since && x.start_time<=until && (newPatch || x.match_id!==2020) &&
      x.mode===2 && x.duration>=600 && ['professional','premium'].includes(x.tier) && typeof x.radiant_win==='boolean' &&
      x.radiant_team.length===5 && x.dire_team.length===5 && new Set([...x.radiant_team,...x.dire_team]).size===10).sort((a,b)=>b.start_time-a.start_time);
    return Response.json({rows});
  });
  const server=makeServer({refreshCooldownMs:0}).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});
  const root=`http://127.0.0.1:${server.address().port}`;
  const q='scope=pro&radiant=61,2&dire=80';
  const get=params=>actualFetch(`${root}/api/lineup?${params}`);
  const refresh=()=>actualFetch(`${root}/api/refresh?${q}`,{method:'POST',headers:{Origin:root}});
  for (const params of [q+'&rank=4',q+'&scope=pro',q+'&positions=1','scope=pro','scope=xyz&radiant=61','scope=pro&radiant=61&dire=61','scope=pro&radiant=999']) {
    assert.equal((await get(params)).status,400,params);
  }
  assert.equal(sourceCalls,0);
  const [a,b]=await Promise.all([get(q),get('scope=pro&radiant=2,61&dire=80')]);
  assert.equal(a.status,200); assert.equal(b.status,200);
  const combo=await a.json(), shuffled=await b.json();
  assert.deepEqual([combo.mode,combo.rank,combo.label,combo.patch.name],['pro',null,'职业赛事','7.41']);
  assert.deepEqual([combo.matches,combo.radiantWins,combo.direWins,combo.radiantRate,combo.direRate],[2,1,1,50,50]);
  assert.deepEqual(combo.coverage,{games:3,leagues:2,capped:false});
  assert.deepEqual(combo.examples,[{id:2002,league:'Fixture 502',radiantWon:false},{id:2001,league:'Fixture 501',radiantWon:true}]);
  assert.deepEqual(shuffled.examples,combo.examples);
  const swapped=await (await get('scope=pro&radiant=80&dire=61,2')).json();
  assert.deepEqual([swapped.matches,swapped.radiantRate,swapped.direRate],[1,0,100]);
  const single=await (await get('scope=pro&dire=80')).json();
  assert.equal(single.matches,2);
  const zero=await (await get('scope=pro&radiant=61,80')).json();
  assert.deepEqual([zero.matches,zero.radiantRate,zero.direRate,zero.examples],[0,null,null,[]]);
  assert.equal(sourceCalls,1);
  newPatch=true;
  const updated=await refresh(); assert.equal(updated.status,200);
  const {patch,lineup}=await updated.json();
  assert.deepEqual([patch.name,lineup.patch.name,lineup.matches,lineup.direRate],['7.41a','7.41a',1,100]);
  assert.equal(sourceCalls,2);
  fail=true;
  const unavailable=await refresh(); assert.equal(unavailable.status,502);
  assert.match((await unavailable.json()).error,/503/);
  fail=false; malformed=true;
  const invalid=await get(q); assert.equal(invalid.status,502);
  assert.match((await invalid.json()).error,/有效的职业赛事阵容/);
  malformed=false;
  assert.equal((await get(q)).status,200,'数据失败不应写入缓存');
});
