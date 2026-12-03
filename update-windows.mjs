import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdtemp, open, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { appVersion, compareVersions, maxAssetSize, UpdateError } from './updater.mjs';

const stagePrefix = '.dota2-update-';
const previousName = 'previous.exe';
const nextName = 'next.exe';
const manifestName = 'update.json';
const readyName = 'prepared';
export const rollbackEnv = 'DOTA2_CN_UPDATE_ROLLBACK';
const validPort = port => Number.isInteger(port) && port >= 1024 && port <= 65535;
const live = child => child.exitCode === null && child.signalCode === null;

async function digest(file, size) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > maxAssetSize || (size !== undefined && stat.size !== size)) {
    throw new Error('更新文件的类型或大小不正确');
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function spawnExe(file, args, env) {
  // On Windows libuv puts ordinary children in a kill-on-parent-exit job.
  const child = spawn(file, args, { cwd: dirname(file), stdio: 'inherit', windowsHide: false, detached: true, env });
  await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.once('spawn', resolve);
  });
  return child;
}

export async function prepareWindowsUpdate(release, download, port) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !validPort(port)) {
    throw new UpdateError('此运行环境不支持自动替换 Windows x64 EXE。', 409);
  }
  const target = await realpath(process.execPath);
  if (!basename(target).toLowerCase().endsWith('.exe')) throw new UpdateError('无法识别当前程序的 EXE 文件。');
  const stage = await mkdtemp(join(dirname(target), stagePrefix));
  let helper;
  try {
    // Never touch the running image until the entire new image has been verified.
    await download(join(stage, nextName));
    const runner = join(stage, previousName);
    await copyFile(target, runner, constants.COPYFILE_EXCL);
    const marker = randomBytes(24).toString('hex');
    await writeFile(join(stage, manifestName), JSON.stringify({ target: basename(target), port, marker,
      parentPid: process.pid, version: release.version, size: release.asset.size, digest: release.asset.digest }), { flag: 'wx' });
    helper = await spawnExe(runner, ['--apply-software-update']);
    const deadline = Date.now() + 15000;
    while (live(helper) && Date.now() < deadline) {
      const prepared = await readFile(join(stage, readyName), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      if (prepared === marker && live(helper)) {
        // Keep the existing console, but allow the original process to exit.
        helper.unref();
        return;
      }
      await delay(125);
    }
    throw new UpdateError('未能准备替换程序，旧版仍在运行。请关闭其他版本窗口后重试，或手动下载。');
  } catch (error) {
    // A running helper owns its staging directory; do not race its cleanup.
    if (!helper || !live(helper)) await rm(stage, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function readTicket(runner) {
  const stage = dirname(runner);
  if (basename(runner).toLowerCase() !== previousName || !/^\.dota2-update-[0-9a-z]{6}$/i.test(basename(stage))) {
    throw new Error('更新助手必须由程序从专用暂存目录启动');
  }
  const file = join(stage, manifestName);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 4096) throw new Error('更新记录无效');
  const ticket = JSON.parse(await readFile(file, 'utf8'));
  if (typeof ticket.target !== 'string' || basename(ticket.target) !== ticket.target || /[<>:"/\\|?*\x00-\x1f]/.test(ticket.target)
      || !ticket.target.toLowerCase().endsWith('.exe') || typeof ticket.version !== 'string' || compareVersions(ticket.version, appVersion) <= 0
      || !validPort(ticket.port) || !Number.isSafeInteger(ticket.parentPid) || ticket.parentPid <= 0 || ticket.parentPid === process.pid
      || !Number.isSafeInteger(ticket.size) || ticket.size < 2 || ticket.size > maxAssetSize || !/^[0-9a-f]{64}$/.test(ticket.digest)
      || !/^[0-9a-f]{48}$/.test(ticket.marker)) throw new Error('更新记录无效');
  return ticket;
}

function processIsAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function waitForParent(pid) {
  const deadline = Date.now() + 20000;
  while (processIsAlive(pid)) {
    if (Date.now() >= deadline) throw new Error('原程序仍在运行，取消替换');
    await delay(150);
  }
}

async function replaceFile(source, target) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try { await rename(source, target); return; }
    catch (error) {
      if (Date.now() >= deadline || !['EACCES', 'EPERM', 'EBUSY'].includes(error.code)) throw error;
      await delay(200);
    }
  }
}

const restartPidEnv = 'DOTA2_RESTART_PID_FILE';
const stagePattern = /^\.dota2-update-[0-9a-z]{6}$/i;

export async function acknowledgeWindowsRestart() {
  const marker = process.env[restartPidEnv];
  if (!marker) return;
  delete process.env[restartPidEnv];
  delete process.env.DOTA2_RESTART_EXE;
  const targetDir = dirname(await realpath(process.execPath)).toLowerCase();
  const stage = await realpath(dirname(marker));
  if (dirname(stage).toLowerCase() !== targetDir || !stagePattern.test(basename(stage))
    || !['restart.pid', 'rollback.pid'].includes(basename(marker))) throw new Error('更新启动回执路径不正确');
  await writeFile(join(stage, basename(marker)), String(process.pid), { flag: 'wx' });
}

async function restart(target, port, rollback, stage) {
  const marker = join(stage, rollback ? 'rollback.pid' : 'restart.pid');
  // cmd expands this path exactly once, inside quotes; never interpolate user paths into the command text.
  if (/["\x00-\x1f]/.test(target)) throw new Error('程序路径不能用于自动重启');
  const env = { ...process.env, PORT: String(port), DOTA2_RESTART_EXE: target, [restartPidEnv]: marker };
  delete env[rollbackEnv];
  if (rollback) env[rollbackEnv] = '1';
  const cmd = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  await new Promise((resolve, reject) => {
    const starter = spawn(cmd, ['/d', '/v:off', '/c', 'start "" "%DOTA2_RESTART_EXE%" --serve'],
      { cwd: dirname(target), env, detached: true, windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore', timeout: 6000 });
    starter.on('error', reject);
    starter.on('close', code => code === 0 ? resolve() : reject(new Error('无法在新窗口启动程序')));
  });
  const deadline = Date.now() + 6500;
  while (Date.now() < deadline) {
    const receipt = await readFile(marker, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    if (/^[1-9]\d{0,9}$/.test(receipt)) {
      await unlink(marker).catch(() => {});
      return Number(receipt);
    }
    await delay(125);
  }
  throw new Error('无法确认重新启动的进程');
}

async function launched(pid, port, version) {
  const deadline = Date.now() + 15000;
  while (processIsAlive(pid) && Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/update/status`, { signal: AbortSignal.timeout(750), redirect: 'error' });
      if (response.ok && (await response.json()).currentVersion === version && processIsAlive(pid)) return true;
    } catch { /* brief loss of the loopback server is expected during restart */ }
    await delay(225);
  }
  return false;
}

async function stopSpawned(pid) {
  if (!pid || !processIsAlive(pid)) return;
  try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  const deadline = Date.now() + 3000;
  while (processIsAlive(pid)) {
    if (Date.now() >= deadline) throw new Error('新版进程未退出，无法自动恢复');
    await delay(100);
  }
}

export async function applyWindowsUpdate() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('更新助手仅支持 Windows x64');
  const runner = await realpath(process.execPath);
  const stage = dirname(runner);
  const ticket = await readTicket(runner);
  const target = join(dirname(stage), ticket.target);
  const next = join(stage, nextName);
  const lockPath = join(dirname(stage), `${stagePrefix}${createHash('sha256').update(ticket.target.toLowerCase()).digest('hex').slice(0, 20)}.lock`);
  // An exclusive lock covers repeated launches of the same executable, even on different ports.
  const lock = await open(lockPath, 'wx');
  let parentExited = false, replaced = false, child;
  try {
    const previous = await digest(runner);
    if (await digest(next, ticket.size) !== ticket.digest || await digest(target) !== previous) {
      throw new Error('暂存包或当前 EXE 在更新前发生变化');
    }
    if (!processIsAlive(ticket.parentPid)) throw new Error('无法确认旧版进程仍在运行');
    await writeFile(join(stage, readyName), ticket.marker, { flag: 'wx' });
    await waitForParent(ticket.parentPid);
    parentExited = true;
    if (await digest(target) !== previous) throw new Error('原 EXE 已在其他操作中变更');
    await replaceFile(next, target);
    replaced = true;
    child = await restart(target, ticket.port, false, stage);
    if (!await launched(child, ticket.port, ticket.version)) throw new Error('新版启动验证失败');
    console.log(`软件已更新到 v${ticket.version}。`);
  } catch (error) {
    if (!parentExited) throw error;
    console.error(`更新失败，正在尝试恢复原版：${error.message}`);
    try {
      await stopSpawned(child);
      if (replaced) {
        const restore = join(stage, 'restore.exe');
        await copyFile(runner, restore, constants.COPYFILE_EXCL);
        await replaceFile(restore, target);
      }
      const fallback = await restart(target, ticket.port, true, stage);
      if (!await launched(fallback, ticket.port, appVersion)) throw new Error('未能确认旧版已在原端口启动');
    } catch (recovery) {
      throw new Error(`${recovery.message}。原版备份仍在「${runner}」，可手动恢复。`);
    }
  } finally {
    await lock.close();
    await unlink(lockPath).catch(() => {});
  }
}
