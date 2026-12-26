import { AsyncLocalStorage } from 'node:async_hooks';
import { setMaxListeners } from 'node:events';

const context = new AsyncLocalStorage();
let sequence = 0;
let requests = 0, finished = 0, elapsed = 0, cancelled = 0;
let cacheHits = 0, cacheMisses = 0, running = 0;
const queue = [];

export function runtimeStats() {
  const lookups = cacheHits + cacheMisses;
  return { requests, averageMs: finished ? Math.round(elapsed / finished) : null,
    cacheHits, cacheMisses, hitRate: lookups ? Math.round(1000 * cacheHits / lookups) / 10 : null,
    running, queued: queue.length, cancelled };
}

export async function withQuery(signal, fn) {
  signal?.throwIfAborted();
  const result = await context.run({ signal, priority: ++sequence }, fn);
  // Some callers use allSettled to tolerate unavailable sources.
  signal?.throwIfAborted();
  return result;
}

export async function networkRequest(timeout, fn) {
  const parent = context.getStore()?.signal;
  parent?.throwIfAborted();
  const deadline = AbortSignal.timeout(timeout);
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  const start = performance.now();
  requests++;
  try {
    const result = await fn(signal);
    parent?.throwIfAborted();
    return result;
  } catch (error) {
    if (parent?.aborted) { cancelled++; throw parent.reason; }
    throw error;
  } finally {
    elapsed += performance.now() - start;
    finished++;
  }
}

// Each pending entry owns a signal independent of its first caller. Nested
// cache loads subscribe to that signal, not to the initiating browser tab.
function subscribe(entry, signal) {
  if (!entry.pending) return entry.promise;
  if (!signal) {
    entry.pinned = true; // CLI callers have no cancellation and share Promise identity.
    return entry.promise;
  }
  entry.users++;
  return new Promise((resolve, reject) => {
    const abort = () => {
      reject(signal.reason);
      if (--entry.users === 0 && !entry.pinned && entry.pending) {
        entry.remove();
        entry.controller.abort(signal.reason);
      }
    };
    signal.addEventListener('abort', abort, { once: true });
    entry.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function memoize(load, ttl) {
  const entries = new Map();
  const get = (key = '') => {
    const { signal, priority = 0 } = context.getStore() ?? {};
    if (signal?.aborted) return Promise.reject(signal.reason);
    const previous = entries.get(key);
    if (previous && (previous.pending || previous.expires > Date.now())) {
      cacheHits++;
      previous.priority = Math.max(priority, previous.priority);
      return subscribe(previous, signal);
    }
    cacheMisses++;
    for (const [k, entry] of entries) if (!entry.pending && entry.expires <= Date.now()) entries.delete(k);
    const controller = new AbortController();
    // One sample may legitimately fan out to 24 independent match subscriptions.
    setMaxListeners(0, controller.signal);
    const entry = { pending: true, users: 0, controller, signal: controller.signal, priority,
      remove() { if (entries.get(key) === entry) entries.delete(key); } };
    entry.promise = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return context.run(entry, load, key);
    }).then(result => {
      entry.pending = false;
      entry.expires = Date.now() + (typeof ttl === 'function' ? ttl(result) : ttl);
      return result;
    }).catch(error => {
      entry.pending = false;
      entry.remove();
      throw error;
    });
    entries.set(key, entry);
    return subscribe(entry, signal);
  };
  get.clear = () => entries.clear();
  return get;
}

// Queue cache misses only. Newer views take priority, preserving FIFO within a view.
export function scheduleDetail(load) {
  const owner = context.getStore();
  const signal = owner?.signal;
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const task = { owner, load, resolve, reject, abort() {
      queue.splice(queue.indexOf(task), 1);
      cancelled++;
      reject(signal.reason);
    } };
    signal?.addEventListener('abort', task.abort, { once: true });
    queue.push(task);
    drain();
  });
}

function drain() {
  while (running < 4 && queue.length) {
    const next = queue.reduce((a, b) => (b.owner?.priority ?? 0) > (a.owner?.priority ?? 0) ? b : a);
    queue.splice(queue.indexOf(next), 1);
    next.owner?.signal?.removeEventListener('abort', next.abort);
    running++;
    // The task releasing a slot may belong to an unrelated (even aborted) query.
    context.run(next.owner, async () => {
      try { next.resolve(await next.load()); }
      catch (error) { next.reject(error); }
      finally { running--; drain(); }
    });
  }
}
