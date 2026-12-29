import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireWindowsUpdateLock, spawnWindowsExecutable, stopWindowsExecutable, waitForWindowsRestart } from './update-windows.mjs';

const windows = process.platform === 'win32';
const lockName = target => `.dota2-update-${createHash('sha256').update(target.toLowerCase()).digest('hex').slice(0, 20)}.lock`;
const updaterUrl = new URL('./update-windows.mjs', import.meta.url).href;

async function temporary(fn) {
  const directory = await mkdtemp(join(tmpdir(), 'dota2-中文-update-test-'));
  try { await fn(directory); }
  finally { await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
}

test('restart timeout retains an owned handle and stops only its child', { skip: !windows }, async () => temporary(async directory => {
  const marker = join(directory, 'restart.pid');
  const survivor = await spawnWindowsExecutable(process.execPath, ['-e', 'setInterval(()=>{},1000)']);
  const child = await spawnWindowsExecutable(process.execPath, ['-e', 'setInterval(()=>{},1000)']);
  try {
    // A receipt naming a different live process must not transfer ownership.
    await writeFile(marker, String(survivor.pid));
    await assert.rejects(waitForWindowsRestart(child, marker, 200), /无法确认/);
    await stopWindowsExecutable(child);
    assert.notEqual(child.exitCode ?? child.signalCode, null);
    assert.equal(survivor.exitCode, null);
    process.kill(survivor.pid, 0);
    // Repeated stop is harmless; it must not address a possibly reused PID.
    await stopWindowsExecutable(child);
  } finally {
    await stopWindowsExecutable(child);
    await stopWindowsExecutable(survivor);
  }
}));

test('owned restart accepts only its actual PID', { skip: !windows }, async () => temporary(async directory => {
  const marker = join(directory, 'restart.pid');
  const child = await spawnWindowsExecutable(process.execPath, ['-e', 'setInterval(()=>{},1000)']);
  try {
    await writeFile(marker, String(child.pid));
    await waitForWindowsRestart(child, marker, 200);
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  } finally { await stopWindowsExecutable(child); }
}));

test('kernel lock serializes concurrent helpers and recovers after forced exit', { skip: !windows }, async () => temporary(async directory => {
  const target = join(directory, '中文 % & tool.exe');
  const code = `import {acquireWindowsUpdateLock} from ${JSON.stringify(updaterUrl)}; await acquireWindowsUpdateLock(${JSON.stringify(target)}); process.stdout.write('ready'); setInterval(()=>{},1000);`;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(owner, 'exit');
  try {
    const [chunk] = await once(owner.stdout, 'data');
    assert.equal(chunk.toString(), 'ready');
    const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => acquireWindowsUpdateLock(target)));
    assert.ok(attempts.every(result => result.status === 'rejected'));
    assert.equal(JSON.parse(await readFile(join(directory, lockName('中文 % & tool.exe')), 'utf8')).pid, owner.pid);
    owner.kill('SIGKILL');
    await exited;
    const racing = await Promise.allSettled(Array.from({ length: 8 }, () => acquireWindowsUpdateLock(target)));
    const winners = racing.filter(result => result.status === 'fulfilled');
    assert.equal(winners.length, 1, 'exactly one helper may reclaim a stale lock');
    const recovered = winners[0].value;
    await assert.rejects(acquireWindowsUpdateLock(target));
    await recovered.close();
    assert.deepEqual(await readdir(directory), []);
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
    await exited;
  }
}));

test('live PID locks are retained; old empty locks are safely reclaimed', { skip: !windows }, async () => temporary(async directory => {
  const target = join(directory, 'tool.exe');
  const path = join(directory, lockName('tool.exe'));
  await writeFile(path, JSON.stringify({ pid: process.pid }));
  await assert.rejects(acquireWindowsUpdateLock(target), /仍在运行/);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).pid, process.pid);
  await writeFile(path, '');
  const lock = await acquireWindowsUpdateLock(target);
  await lock.close();
  assert.deepEqual(await readdir(directory), []);
  // Killing a helper during its diagnostic metadata write can leave partial JSON.
  await writeFile(path, '{"pid":');
  const partial = await acquireWindowsUpdateLock(target);
  await partial.close();
  assert.deepEqual(await readdir(directory), []);
}));

test('legacy empty lock is not reclaimed while a staging helper is alive', { skip: !windows }, async () => temporary(async directory => {
  const { mkdir } = await import('node:fs/promises');
  const stage = join(directory, '.dota2-update-ABC123');
  await mkdir(stage);
  const helper = join(stage, 'previous.exe');
  await copyFile(process.execPath, helper);
  const child = await spawnWindowsExecutable(helper, ['-e', 'setInterval(()=>{},1000)']);
  const target = join(directory, 'tool.exe');
  const path = join(directory, lockName('tool.exe'));
  try {
    await writeFile(path, '');
    await assert.rejects(acquireWindowsUpdateLock(target), /旧版更新助手仍在运行/);
    assert.equal(await readFile(path, 'utf8'), '');
  } finally { await stopWindowsExecutable(child); }
  const lock = await acquireWindowsUpdateLock(target);
  await lock.close();
}));
