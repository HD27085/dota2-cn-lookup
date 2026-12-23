import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile('app.js', 'utf8');
function slice(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} → ${end}`);
  return source.slice(from, to);
}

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
  const context = vm.createContext({
    window: { IntersectionObserver: Observer }, console,
    element: tag => new Node(tag), icon: () => new Node('svg'),
    webUrl: value => /^https:\/\//.test(value ?? '') ? value : '',
  });
  vm.runInContext(slice('  const pictureObserver', '  class ApiError'), context);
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
  const context = vm.createContext({ window: {}, console, element: tag => new Node(tag), icon: () => new Node('svg'), webUrl: value => value });
  vm.runInContext(slice('  const pictureObserver', '  class ApiError'), context);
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
  const context = vm.createContext({
    state, window: { requestAnimationFrame: fn => { frames.push(fn); return frames.length; } }, console,
    $: id => containers[id],
    renderModule(id, render) { render(); },
    renderRankStats: () => rendered.push('ranks'), renderSimpleSkills: value => rendered.push(`simple:${value.id}`),
    renderSkills: value => rendered.push(`skills:${value.id}`), renderRoutes: value => rendered.push(`routes:${value.id}`),
    renderEquipmentPlans: (_, hero) => rendered.push(`plans:${hero.id}`), renderItems: value => rendered.push(`items:${value.id}`),
  });
  vm.runInContext(slice('  let heroPaint = 0;', '  async function fetchHero'), context);
  return { context, frames, state, rendered, dataWith, ids, containers,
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
  h.context.renderDeferredHero(b);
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
