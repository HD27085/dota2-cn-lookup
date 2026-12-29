import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('./frontend/update.js', import.meta.url), 'utf8');
const latest = { version: '1.8.0', size: 1024, releaseUrl: 'https://github.com/HD27085/dota2-cn-lookup/releases/tag/v1.8.0' };
const state = (phase, extra = {}) => ({ currentVersion: '1.7.0', automatic: true, phase, latest, downloaded: 128, error: null, ...extra });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

class Node {
  constructor() {
    this.textContent = ''; this.hidden = false; this.open = false;
    this.listeners = new Map(); this.attributes = new Map(); this.classes = new Set();
    this.classList = { toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name) };
  }
  addEventListener(name, listener) { this.listeners.set(name, listener); }
  emit(name, event = {}) { this.listeners.get(name)?.(event); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  removeAttribute(name) { this.attributes.delete(name); }
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; this.emit('close'); }
}

function harness() {
  const nodes = new Map(), timers = [], calls = [];
  let now = 0, reloads = 0, inFlight = 0, peakInFlight = 0;
  const $ = id => { if (!nodes.has(id)) nodes.set(id, new Node()); return nodes.get(id); };
  class ApiError extends Error { constructor(status, data, message = data?.error || '无效更新状态') { super(message); this.status = status; } }
  const context = vm.createContext({
    URLSearchParams, AbortSignal, SyntaxError,
    Date: { now: () => now },
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); },
    window: { location: { reload: () => { reloads++; } } },
    fetch: (url, options) => new Promise((resolve, reject) => {
      inFlight++; peakInFlight = Math.max(peakInFlight, inFlight);
      calls.push({ url, options,
        reply(data, status = 200) { inFlight--; resolve({ ok: status >= 200 && status < 300, status, json: async () => data }); },
        fail(error = new TypeError('disconnected')) { inFlight--; reject(error); },
      });
    }),
  });
  vm.runInContext(source.replace('export function setupSoftwareUpdate', 'function setupSoftwareUpdate'), context);
  context.setupSoftwareUpdate({ $, countText: String, ApiError,
    isRecord: value => value !== null && typeof value === 'object' && !Array.isArray(value),
    text: value => typeof value === 'string' && value.length > 0, message: error => error.message,
  });
  return {
    $, calls, timers,
    get reloads() { return reloads; }, get peakInFlight() { return peakInFlight; },
    click(id) { $(id).emit('click'); },
    async tick() {
      assert.equal(timers.length, 1, 'exactly one polling timer must be pending');
      const timer = timers.shift(); now += timer.delay; timer.callback(); await flush();
    },
    async reply(data, status) { calls.at(-1).reply(data, status); await flush(); },
    async fail() { calls.at(-1).fail(); await flush(); },
  };
}

function duplicateClicks(h) {
  h.click('update-check'); h.click('update-retry'); h.click('update-install');
  h.click('update-close'); h.click('update-check'); h.click('update-retry'); h.click('update-install');
}

for (const phase of ['downloading', 'verifying', 'restarting']) {
  for (const succeeds of [true, false]) {
    const h = harness();
    h.click('update-check');
    duplicateClicks(h);
    assert.equal(h.calls.length, 1, 'repeated clicks must not overlap the initial check');
    assert.equal(h.calls[0].url, '/api/update/check');
    assert.equal(h.calls[0].options.method, 'POST');
    await h.reply(state(phase));
    assert.equal(h.$('update-check-label').textContent, '更新进度');
    assert.equal(h.$('update-retry').hidden, true);
    assert.match(h.$('update-help').textContent, /关闭面板不会取消更新/);
    assert.equal(h.$('update-download').hidden, phase !== 'downloading');
    duplicateClicks(h);
    assert.equal(h.calls.length, 1, 'reopening a busy dialog must reuse its watcher');
    await h.tick();
    assert.equal(h.calls.at(-1).url, '/api/update/status');
    duplicateClicks(h);
    assert.equal(h.calls.length, 2, 'clicks during a pending status request cannot start another request');
    assert.equal(h.timers.length, 0, 'polls are sequential, not an interval');
    if (succeeds) {
      await h.fail();
      assert.match(h.$('update-status').textContent, /等待恢复/);
      duplicateClicks(h);
      await h.tick();
      await h.reply(state('current', { currentVersion: latest.version, latest: null }));
      assert.equal(h.reloads, 1);
      assert.match(h.$('update-status').textContent, /正在刷新/);
      duplicateClicks(h);
      assert.equal(h.calls.length, 3, 'reload remains locked if navigation has not completed yet');
    } else {
      h.click('update-close');
      await h.reply(state('error', { error: '校验失败：回归测试' }));
      assert.equal(h.reloads, 0);
      assert.equal(h.$('update-check-label').textContent, '查看更新结果');
      h.click('update-check');
      assert.equal(h.calls.length, 2, 'reopening after failure preserves its result instead of checking again');
      assert.match(h.$('update-status').textContent, /校验失败：回归测试/);
      assert.equal(h.$('update-status').classes.has('is-error'), true);
      assert.equal(h.$('update-retry').hidden, false);
      h.click('update-retry');
      assert.equal(h.calls.length, 3, 'explicit retry is available after a watcher fails');
      await h.reply(state('current'));
    }
    assert.equal(h.peakInFlight, 1);
    assert.equal(h.timers.length, 0);
    console.log(`PASS recovered ${phase}: ${succeeds ? 'reconnect and reload' : 'failure and retry'}, reopen and duplicate-click guard`);
  }
}

{
  const h = harness();
  h.click('update-check');
  await h.reply(state('available'));
  assert.equal(h.$('update-install').hidden, false);
  h.click('update-install'); h.click('update-install'); h.click('update-retry');
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].url, '/api/update/install?version=1.8.0');
  await h.reply(state('downloading'), 202);
  duplicateClicks(h);
  await h.tick();
  await h.reply(state('current', { currentVersion: latest.version }));
  assert.equal(h.reloads, 1);
  assert.equal(h.calls.length, 3);
  assert.equal(h.peakInFlight, 1);
  assert.equal(h.timers.length, 0);
  console.log('PASS local install still shares the sequential watcher and reload path');
}

{
  const h = harness();
  h.click('update-check');
  await h.reply(state('restarting', { latest: null }));
  assert.match(h.$('update-status').textContent, /无法确认正在安装的目标版本/);
  assert.equal(h.$('update-status').classes.has('is-error'), true);
  assert.equal(h.timers.length, 0);
  assert.equal(h.reloads, 0);
  console.log('PASS missing recovery target reports a retryable error rather than polling blindly');
}
