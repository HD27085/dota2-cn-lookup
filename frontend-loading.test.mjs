import assert from 'node:assert/strict';
import { createHeroPanels } from './frontend/hero-panels.js';
import { createPictures } from './frontend/images.js';
import { runtimeRows, sampleLabels, setupRuntime } from './frontend/metrics.js';
import { setupSoftwareUpdate } from './frontend/update.js';

class Node {
  constructor(tag = 'div') {
    this.tag = tag;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parent = null;
    this.dataset = {};
    this.listeners = new Map();
  }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { for (const node of this.children) node.parent = null; this.children = []; this.append(...nodes); }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  querySelectorAll(selector) {
    assert.equal(selector, 'img[data-src]');
    return this.children.flatMap(node => node.tag === 'img' && node.dataset.src ? [node] : node.querySelectorAll(selector));
  }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this); this.parent = null; }
}

function images() {
  let callback;
  const observed = new Set();
  class Observer {
    constructor(fn, options) { callback = fn; assert.equal(options.rootMargin, '96px'); }
    observe(node) { observed.add(node); }
    unobserve(node) { observed.delete(node); }
  }
  const context = createPictures({
    Observer,
    element: tag => new Node(tag), icon: () => new Node('svg'),
    webUrl: value => /^https:\/\//.test(value ?? '') ? value : '',
  });
  return { context, observed, intersect(nodes, intersecting = true) { callback(nodes.map(target => ({ target, isIntersecting: intersecting }))); } };
}

{
  const { context, observed, intersect } = images();
  const container = new Node();
  context.picture(container, 'item', 'https://cdn.example/item.png', true);
  assert.equal(container.children.length, 2, 'fallback icon stays underneath the optional image');
  const image = container.children[1];
  assert.equal(image.tag, 'img');
  assert.equal(image.src, undefined, 'lazy images must not request before intersecting');
  assert.equal(image.dataset.src, 'https://cdn.example/item.png');
  assert.equal(image.loading, 'lazy');
  assert.equal(image.fetchPriority, 'low');
  assert.equal(observed.size, 1);
  intersect([image], false);
  assert.equal(image.src, undefined);
  assert.equal(observed.size, 1);
  intersect([image]);
  assert.equal(image.src, 'https://cdn.example/item.png');
  assert.equal(observed.size, 0);
  assert.equal(image.src, 'https://cdn.example/item.png');
  image.parent = container;
  image.listeners.get('error')();
  assert.deepEqual(container.children.map(node => node.tag), ['svg']);
  assert.equal(observed.size, 0);

  context.picture(container, 'item', 'https://cdn.example/old.png', true);
  assert.equal(observed.size, 1);
  context.picture(container, 'item', 'https://cdn.example/new.png', true);
  assert.equal(observed.size, 1, 'replacing an observed image releases its old reference');
  assert.equal(container.children.find(node => node.tag === 'img').dataset.src, 'https://cdn.example/new.png');
  context.picture(container, 'item', 'javascript:alert(1)', true);
  assert.equal(container.children[0].tag, 'svg');
  assert.equal(observed.size, 0);
}

{
  // Without IntersectionObserver the standard native lazy-loading attribute still applies immediately.
  const context = createPictures({ Observer: null, element: tag => new Node(tag), icon: () => new Node('svg'), webUrl: value => value });
  const container = new Node();
  context.picture(container, 'item', 'https://cdn.example/native.png', true);
  assert.equal(container.children.find(node => node.tag === 'img').src, 'https://cdn.example/native.png');
  assert.equal(container.children.find(node => node.tag === 'img').loading, 'lazy');
}
console.log('PASS image requests are deferred until near viewport, with native fallback and observer cleanup');

function renderer(initialMode = 'simple') {
  const ids = ['hero-ranks', 'hero-skills-simple', 'hero-skills', 'hero-routes', 'hero-equipment-plans', 'hero-items'];
  const containers = Object.fromEntries(ids.map(id => [id, new Node()]));
  const frames = [];
  const state = { route: { view: 'hero' }, skillMode: initialMode };
  const rendered = [];
  const dataWith = id => ({ hero: { id }, ranks: {}, builds: { id } });
  const pictures = images();
  const context = createHeroPanels({
    state, schedule: fn => frames.push(fn),
    $: id => containers[id],
    releasePictures: pictures.context.releasePictures,
    renderModule(id, render) { render(); },
    renderRankStats: () => rendered.push('ranks'), renderSimpleSkills: value => rendered.push(`simple:${value.id}`),
    renderSkills: value => rendered.push(`skills:${value.id}`), renderRoutes: value => rendered.push(`routes:${value.id}`),
    renderEquipmentPlans: (_, hero) => rendered.push(`plans:${hero.id}`), renderItems: value => rendered.push(`items:${value.id}`),
  });
  return { context, frames, state, rendered, dataWith, ids, containers, pictures,
    step() { assert.ok(frames.length, 'expected a scheduled frame'); frames.shift()(); },
    drain() { while (frames.length) this.step(); } };
}

{
  const h = renderer();
  const a = h.dataWith('A');
  h.context.renderDeferredHero(a);
  assert.deepEqual(h.rendered, [], 'first frame must not build data panels');
  h.step();
  assert.deepEqual(h.rendered, [], 'second frame is reserved for the data panels');
  h.step();
  assert.deepEqual(h.rendered, ['ranks', 'simple:A', 'plans:A', 'items:A']);
  assert.equal(h.frames.length, 0);
  h.state.skillMode = 'detailed';
  h.context.renderSkillPanels();
  assert.deepEqual(h.rendered.slice(4), ['skills:A', 'routes:A']);
  assert.equal(h.containers['hero-skills-simple'].children.length, 0, 'detailed mode need not duplicate the hidden simple panel');
  h.context.renderSkillPanels();
  assert.equal(h.rendered.length, 6, 'mode redraws are idempotent');

  const b = h.dataWith('B');
  const pending = ['hero-equipment-plans', 'hero-items'].map(id => {
    const details = new Node('details'), imageBox = new Node('span');
    details.append(imageBox);
    h.containers[id].append(details);
    h.pictures.context.picture(imageBox, 'item', 'https://cdn.example/hidden.png', true);
    return imageBox.children[1];
  });
  assert.equal(h.pictures.observed.size, 2);
  h.context.renderDeferredHero(b);
  assert.equal(h.pictures.observed.size, 0, 'refresh releases nested equipment images');
  h.pictures.intersect(pending);
  assert.ok(pending.every(image => !image.src), 'queued callbacks must not start stale image requests');
  assert.ok(h.ids.every(id => h.containers[id].children.length === 0), 'previous hero panels are cleared before the deferred paint');
  h.drain();
  assert.deepEqual(h.rendered.slice(6), ['ranks', 'skills:B', 'routes:B', 'plans:B', 'items:B']);
  h.state.skillMode = 'simple';
  h.context.renderSkillPanels();
  assert.deepEqual(h.rendered.slice(-1), ['simple:B']);
}
{
  const h = renderer();
  const c = h.dataWith('C'), d = h.dataWith('D');
  h.context.renderDeferredHero(c);
  h.step();
  h.context.renderDeferredHero(d);
  h.drain();
  assert.equal(h.rendered.some(value => value.endsWith(':C')), false, 'cancelled hero jobs never render');
  assert.deepEqual(h.rendered, ['ranks', 'simple:D', 'plans:D', 'items:D']);
}
{
  const h = renderer();
  h.context.renderDeferredHero(h.dataWith('E'));
  h.step();
  h.state.route.view = 'home';
  h.context.clearHeroPanels();
  h.state.route.view = 'hero';
  h.drain();
  assert.deepEqual(h.rendered, [], 'leaving the hero screen cancels pending panel work');
}
{
  const h = renderer('detailed');
  h.context.renderDeferredHero(h.dataWith('F'));
  h.drain();
  assert.deepEqual(h.rendered, ['ranks', 'skills:F', 'routes:F', 'plans:F', 'items:F']);
}
console.log('PASS deferred hero paint, on-demand detailed skills, switch/refresh cancellation and stale DOM clearing');

{
  const coverage = { matches: 6, failed: 2, limit: 12 };
  const labels = sampleLabels({ aggregateBounded: false, immortalBounded: true, coverage, rows: [{ rank: 2, picks: 300 }] });
  assert.deepEqual(labels, ['平均勋章 · 全补丁公开样本', '冠绝 · 个人勋章抽样（有限候选）', '核验通过 6 / 8 场（上限 12）', '2 场未通过或请求失败']);
  assert.deepEqual(sampleLabels({ bounded: true, rows: [{ picks: 0 }] }, 2), ['平均勋章 · 有限样本']);
  assert.deepEqual(sampleLabels({ aggregateBounded: false, rows: [{ rank: 1, picks: null }] }), []);
  assert.equal(sampleLabels({ bounded: false, coverage }, 8)[0], '冠绝 · 个人勋章抽样');
  assert.deepEqual(sampleLabels({ bounded: false, coverage: null }, 8), []);
  assert.equal(typeof setupSoftwareUpdate, 'function');
}
console.log('PASS independent rank scopes, candidate coverage and unavailable states');

{
  const nodes = new Map();
  const $ = id => { if (!nodes.has(id)) nodes.set(id, new Node()); return nodes.get(id); };
  const element = (tag, name, value) => Object.assign(new Node(tag), { textContent: value });
  const metrics = { requests: 3, averageMs: 5.2, cacheHits: 1, cacheMisses: 3, hitRate: 25, running: 1, queued: 2, cancelled: 0 };
  assert.equal(runtimeRows(metrics)[2][1], '25%');
  assert.equal(runtimeRows({ ...metrics, hitRate: null })[2][1], '—');
  assert.throws(() => runtimeRows({ ...metrics, hitRate: 200 }));
  const calls = [];
  setupRuntime({ $, element, getJson: (url, signal) => new Promise(resolve => calls.push({ url, signal, resolve })) });
  const panel = $('runtime'), reload = $('runtime-reload'), list = $('runtime-data');
  assert.equal(calls.length, 0);
  panel.open = true;
  const first = panel.listeners.get('toggle')();
  await reload.listeners.get('click')();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/runtime');
  panel.open = false;
  panel.listeners.get('toggle')();
  assert.ok(calls[0].signal.aborted);
  panel.open = true;
  const second = panel.listeners.get('toggle')();
  calls[1].resolve(metrics);
  await second;
  calls[0].resolve(null);
  await first;
  assert.equal(list.children.length, 7);
  assert.equal(reload.disabled, false);
  const retry = reload.listeners.get('click')();
  calls[2].resolve({});
  await retry;
  assert.equal(list.children.length, 0);
  assert.match($('runtime-status').textContent, /重试/);
}
console.log('PASS runtime metrics are on demand, cancellable, validated and retryable');
