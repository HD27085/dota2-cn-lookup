import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { memoize, request, runtimeStats, withQuery } from './sources.mjs';
import { clearStatsCaches, getHeroRanks } from './stats.mjs';

const cancelled = promise => assert.rejects(promise, { name: 'AbortError' });

function pendingFetch(signal) {
  const { promise, resolve, reject } = Promise.withResolvers();
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  return { signal, promise, finish: value => resolve(Response.json(value)) };
}

test('共享嵌套缓存只在最后一个订阅者断开后取消，立即重查不复用已取消请求', async t => {
  const before = runtimeStats();
  const calls = [];
  t.mock.method(globalThis, 'fetch', (_, { signal }) => {
    const call = pendingFetch(signal);
    calls.push(call);
    return call.promise;
  });
  const data = memoize(() => request('https://example.org/data'), 5000);
  const view = memoize(() => data(), 5000);
  const first = new AbortController(), second = new AbortController();
  const a = cancelled(withQuery(first.signal, () => view('x')));
  const b = cancelled(withQuery(second.signal, () => view('x')));
  await tick();
  first.abort();
  await a;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, false);
  second.abort();
  assert.equal(calls[0].signal.aborted, true);
  const retry = view('x');
  await b;
  await tick();
  assert.equal(calls.length, 2);
  calls[1].finish(42);
  assert.equal(await retry, 42);
  assert.equal(await view('x'), 42);
  const after = runtimeStats();
  assert.equal(after.requests - before.requests, 2);
  assert.equal(after.cancelled - before.cancelled, 1);
  assert.equal(after.cacheHits - before.cacheHits, 2);
  assert.equal(after.cacheMisses - before.cacheMisses, 4);
  assert.equal(after.hitRate, 33.3);
  assert.ok(Number.isFinite(after.averageMs));
});

test('榜单候选并发上限为四；新查询优先、相同详情共享，清理旧队列不影响新订阅者', async t => {
  clearStatsCaches();
  t.after(clearStatsCaches);
  const details = new Map();
  t.mock.method(globalThis, 'fetch', (url, { signal }) => {
    const sql = url.searchParams.get('sql');
    if (sql) {
      const ids = sql.includes('floor(') ? [] : sql.includes('2=ANY(') ? [1,2,3,4,5,6] : [1,7];
      return Response.json({ rows: ids.map(match_id => ({ match_id })) });
    }
    const id = Number(url.pathname.split('/').at(-1));
    const call = pendingFetch(signal);
    details.set(id, call);
    return call.promise;
  });
  const finish = id => details.get(id).finish({ match_id: id, start_time: 200, duration: 800,
    lobby_type: 7, game_mode: 22, radiant_win: true,
    players: Array.from({ length: 10 }, (_, i) => ({ player_slot: i < 5 ? i : i + 123, rank_tier: 80, hero_id: i + 2 })) });
  const older = new AbortController(), newer = new AbortController();
  const lookup = (controller, id) => withQuery(controller.signal, () => getHeroRanks({ since: 100 }, { id }));
  const old = cancelled(lookup(older, 2));
  await tick();
  assert.equal(runtimeStats().running, 4);
  assert.equal(runtimeStats().queued, 2);
  const current = lookup(newer, 3);
  await tick();
  assert.equal(runtimeStats().queued, 3);
  finish(2);
  await tick();
  assert.deepEqual([...details.keys()], [1,2,3,4,7]);
  older.abort();
  await old;
  await tick();
  assert.equal(runtimeStats().queued, 0);
  assert.equal(runtimeStats().running, 2);
  for (const id of [3,4]) assert.equal(details.get(id).signal.aborted, true);
  for (const id of [1,7]) {
    assert.equal(details.get(id).signal.aborted, false);
    finish(id);
  }
  assert.equal((await current).rows[7].picks, 2);
  assert.equal(runtimeStats().running, 0);
  assert.deepEqual([...details.keys()], [1,2,3,4,7]);
});
