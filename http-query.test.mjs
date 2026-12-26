import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { makeServer, localHost } from './dota.mjs';
import { clearMetadataCaches } from './sources.mjs';

// Capture the real loopback client; only external calls are mocked.
const client = globalThis.fetch;
async function setup(t) {
  clearMetadataCaches();
  const server = makeServer({ refreshCooldownMs: 0 }).listen(0, localHost);
  await once(server, 'listening');
  const base = `http://${localHost}:${server.address().port}`;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  let heroRequests = 0;
  t.after(() => {
    release.resolve();
    server.close();
    server.closeAllConnections();
    clearMetadataCaches();
  });
  t.mock.method(globalThis, 'fetch', async (input, { signal }) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/herolist')) {
      heroRequests++;
      signal.addEventListener('abort', () => stopped.resolve(), { once: true });
      started.resolve(signal);
      await Promise.race([release.promise, stopped.promise]);
      signal.throwIfAborted();
      return Response.json({ result: { data: { heroes: [{ id: 2, name: 'npc_dota_hero_axe', name_loc: '斧王', name_english_loc: 'Axe' }] } } });
    }
    if (url.pathname.endsWith('/patchnoteslist')) return Response.json({ patches: [{ patch_number: '7.42', patch_timestamp: 1000 }] });
    if (url.hostname === 'api.steampowered.com') return Response.json({});
    throw new Error('unexpected upstream');
  });
  return { server, base, started: started.promise, stopped: stopped.promise, release: release.resolve, calls: () => heroRequests };
}

for (const [path, method] of [['/api/catalog', 'GET'], ['/api/refresh', 'POST']]) {
  test(`${method} ${path}：首位客户端断开不影响另一个标签页`, { timeout: 5000 }, async t => {
    const fixture = await setup(t);
    const url = fixture.base + path;
    const first = new AbortController();
    const closed = once(fixture.server, 'request').then(([, response]) => once(response, 'close'));
    const rejected = assert.rejects(client(url, { method, signal: first.signal }), { name: 'AbortError' });
    const upstream = await fixture.started;
    const connected = once(fixture.server, 'request');
    const second = client(url, { method });
    await connected;
    first.abort();
    await Promise.all([rejected, closed]);
    assert.equal(upstream.aborted, false);
    fixture.release();
    const response = await second;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).heroes[0].id, 2);
    assert.equal(fixture.calls(), 1);
  });

  test(`${method} ${path}：最后一个客户端断开会取消上游，后续可重新查询`, { timeout: 5000 }, async t => {
    const fixture = await setup(t);
    const controller = new AbortController();
    const url = fixture.base + path;
    const rejected = assert.rejects(client(url, { method, signal: controller.signal }), { name: 'AbortError' });
    await fixture.started;
    controller.abort();
    await Promise.all([rejected, fixture.stopped]);
    fixture.release();
    const response = await client(url, { method });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).heroes[0].id, 2);
    assert.equal(fixture.calls(), 2);
    const stats = await client(fixture.base + '/api/runtime');
    assert.equal(stats.headers.get('cache-control'), 'no-store');
    const data = await stats.json();
    assert.ok(data.requests > 0 && data.cancelled > 0);
    assert.ok(data.averageMs >= 0 && data.hitRate >= 0 && data.hitRate <= 100);
    assert.equal(data.queued, 0);
    assert.equal(data.running, 0);
  });
}
