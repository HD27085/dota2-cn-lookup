// End-to-end Windows SEA test; fixture transport is embedded only in these disposable executables.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { applicationAssets, buildWindows } from './build-windows.mjs';

const [, , runtime, runtimeLicense] = process.argv;
assert.ok(process.platform === 'win32' && process.arch === 'x64' && runtime && runtimeLicense,
  'Usage: node scripts/test-windows-update.mjs <Windows x64 Node 26 node.exe> <matching Node LICENSE>');
const fixtureRoot = resolve('node_modules');
await mkdir(fixtureRoot, { recursive: true });
const temp = await mkdtemp(join(fixtureRoot, '.update-e2e-'));
const manifest = JSON.parse(await readFile('package.json','utf8'));
const prior = manifest.version;
assert.match(prior, /^\d+\.\d+\.\d+$/);
const [major, minor, patch] = prior.split('.').map(Number);
const newer = `${major}.${minor}.${patch + 1}`;
const fixture = `import {createReadStream as fixtureRead, statSync as fixtureStat, appendFileSync as fixtureAppend} from 'node:fs';
import {Readable as FixtureReadable} from 'node:stream';
const normalFetch = globalThis.fetch;
const fixtureApi = 'https://api.github.com/repos/HD27085/dota2-cn-lookup/releases/latest';
const fixtureAsset = 'https://github.com/HD27085/dota2-cn-lookup/releases/download/v${newer}/Dota2-CN-Tool-v${newer}-win-x64.exe';
const fixtureCdn = 'https://release-assets.githubusercontent.com/test-fixture';
const {D2_FIXTURE_PAYLOAD, D2_FIXTURE_SHA256, D2_FIXTURE_PIDS} = process.env;
fixtureAppend(D2_FIXTURE_PIDS, JSON.stringify({pid:process.pid,kind:process.argv[2]})+'\\n');
if (process.env.D2_FIXTURE_NO_RECEIPT && process.env.DOTA2_RESTART_PID_FILE && !process.env.DOTA2_CN_UPDATE_ROLLBACK) {
  delete process.env.DOTA2_RESTART_PID_FILE;
}
globalThis.fetch = (input, init) => {
  if (input === fixtureApi) return Promise.resolve(Response.json({tag_name:'v${newer}',draft:false,prerelease:false,assets:[{
    name:'Dota2-CN-Tool-v${newer}-win-x64.exe',state:'uploaded',browser_download_url:fixtureAsset,
    size:fixtureStat(D2_FIXTURE_PAYLOAD).size,digest:'sha256:'+D2_FIXTURE_SHA256,
  }]}));
  if (input === fixtureAsset) return Promise.resolve(new Response(null,{status:302,headers:{Location:fixtureCdn}}));
  if (input === fixtureCdn) return Promise.resolve(new Response(FixtureReadable.toWeb(fixtureRead(D2_FIXTURE_PAYLOAD))));
  return normalFetch(input, init);
};
`;

async function checksum(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

async function freePort() {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const {port} = s.address();
  await new Promise(resolveClose => s.close(resolveClose));
  return port;
}

async function assertUntil(get, predicate, description, ms = 40000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    try { last = await get(); if (predicate(last)) return last; } catch {}
    await delay(250);
  }
  throw new Error(`${description}: ${JSON.stringify(last)}`);
}

async function scenario(previous, payload, resultVersion, resultPhase, tamper = false, noReceipt = false, emptyLock = false) {
  const folder = await mkdtemp(join(temp, 'isolated-'));
  const exe = join(folder, 'Dota 2 中文工具 测试.exe');
  const pids = join(folder, 'test-processes.jsonl');
  await copyFile(previous, exe);
  const previousSum = await checksum(previous);
  const payloadSum = await checksum(payload);
  const port = await freePort();
  const root = `http://127.0.0.1:${port}`;
  const env = { SystemRoot: process.env.SystemRoot, PATH: `${process.env.SystemRoot}\\System32`, PORT: String(port),
    D2_FIXTURE_PAYLOAD: payload, D2_FIXTURE_SHA256: tamper ? '0'.repeat(64) : payloadSum, D2_FIXTURE_PIDS: pids,
    ...(noReceipt ? { D2_FIXTURE_NO_RECEIPT: '1' } : {}) };
  const child = spawn(exe, ['--serve'], { cwd: folder, env, stdio: 'inherit', windowsHide: true });
  const closed = once(child, 'close'); closed.catch(() => {});
  const get = () => fetch(`${root}/api/update/status`, { signal: AbortSignal.timeout(1200) }).then(r => r.json());
  const post = name => fetch(`${root}/api/update/${name}`, {method:'POST', signal:AbortSignal.timeout(2000),
    headers:{Origin:root,'X-Dota2-Update':'1','Sec-Fetch-Site':'same-origin'}});
  try {
    await assertUntil(get, s => s.currentVersion===prior && s.automatic, 'isolated executable did not start');
    assert.deepEqual((await readdir(folder)).sort(), ['Dota 2 中文工具 测试.exe','test-processes.jsonl'].sort());
    if (emptyLock) {
      const key = createHash('sha256').update('Dota 2 中文工具 测试.exe'.toLowerCase()).digest('hex').slice(0, 20);
      await writeFile(join(folder, `.dota2-update-${key}.lock`), '');
    }
    const checked = await (await post('check')).json();
    assert.equal(checked.phase, 'available'); assert.equal(checked.latest.version, newer);
    assert.equal(checked.latest.size,(await stat(payload)).size);
    const response = await post(`install?version=${newer}`);
    assert.equal(response.status,202,await response.clone().text());
    const result = await assertUntil(get, s => s.currentVersion===resultVersion && s.phase===resultPhase, 'software did not reach expected installed version/state');
    assert.equal(await checksum(exe),resultVersion===newer?payloadSum:previousSum);
    if (tamper) {
      assert.match(result.error,/SHA-256/); assert.equal(child.exitCode,null);
      assert.equal((await readdir(folder)).filter(n=>n.startsWith('.dota2-update-')).length,0);
    } else {
      await closed;
      assert.equal(child.exitCode,0);
      const names = await assertUntil(() => readdir(folder), listing => !listing.some(n => n.endsWith('.lock')), 'updater did not release its install lock');
      const stageName = names.find(n=>/^\.dota2-update-[a-z0-9]{6}$/i.test(n));
      assert.ok(stageName); assert.equal(await checksum(join(folder,stageName,'previous.exe')),previousSum);
      const records = (await readFile(pids,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
      await assertUntil(() => {
        try { process.kill(records[1].pid, 0); return false; } catch (error) { if (error.code==='ESRCH') return true; throw error; }
      }, done => done, 'helper must exit without terminating the independent replacement');
      assert.equal((await get()).currentVersion, resultVersion);
      if (resultPhase==='error') assert.match(result.error,/重新启动原版本/);
      if (noReceipt) {
        assert.equal(records.length, 4, 'initial, helper, failed new version, and restored version must all start');
        assert.throws(()=>process.kill(records[2].pid,0), {code:'ESRCH'}, 'unacknowledged new version must be terminated before rollback');
      }
    }
    console.log(`PASS ${noReceipt?'无回执进程可靠终止并回滚':tamper?'不可校验的包不替换':resultPhase==='error'?'启动不成功自动回滚':emptyLock?'遗留空锁回收并完整更新':'完整替换并同端口重启'}: ${result.currentVersion}`);
  } catch (error) {
    const records = (await readFile(pids,'utf8').catch(()=> '')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
    const files = await readdir(folder);
    const stages = await Promise.all(files.filter(f=>/^\.dota2-update-[0-9a-z]{6}$/i.test(f)).map(f=>readdir(join(folder,f))));
    console.error(JSON.stringify({exit:child.exitCode,signal:child.signalCode,files,stages,records:records.map(rec=>{
      try {process.kill(rec.pid,0);return {...rec,running:true};} catch (cause) {return {...rec,running:false,reason:cause.code};}
    }), targetIsOld:(await checksum(exe))===previousSum}));
    throw error;
  } finally {
    // Only terminate the disposable executables spawned by this scenario.
    const data = await readFile(pids,'utf8').catch(()=> '');
    for (const line of data.trim().split('\n').filter(Boolean).reverse()) {
      const {pid} = JSON.parse(line);
      if (Number.isInteger(pid) && pid>0 && pid!==process.pid) {
        try {process.kill(pid,'SIGTERM');} catch (error) {if(error.code!=='ESRCH')throw error;}
      }
    }
    if (child.exitCode===null && child.signalCode===null) child.kill();
    await closed.catch(()=>{});
  }
}

try {
  const launcher = join(temp,'fixture-launch.mjs');
  // Both fixture versions must read every bundled app asset directly from VFS,
  // including lazily loaded frontend modules that startup alone won't exercise.
  const names = Object.keys(await applicationAssets());
  const verifyAssets = `for (const name of ${JSON.stringify(names)}) await readFile(new URL('./' + name, import.meta.url));\n`;
  await writeFile(launcher,fixture + verifyAssets + await readFile(new URL('./windows-launch.mjs',import.meta.url),'utf8'));
  const nextManifest = join(temp,'next-package.json');
  await writeFile(nextManifest,JSON.stringify({...manifest,version:newer}));
  const previous = await buildWindows({runtime,runtimeLicense,launcher,output:join(temp,'old.exe')});
  const next = await buildWindows({runtime,runtimeLicense,launcher,packageFile:nextManifest,output:join(temp,'new.exe')});
  const broken = join(temp,'broken.exe'); await writeFile(broken,'MZ not a runnable PE');
  await scenario(previous,next,newer,'idle');
  await scenario(previous,next,prior,'error',false,true);
  await scenario(previous,next,newer,'idle',false,false,true);
  await scenario(previous,broken,prior,'error');
  await scenario(previous,broken,prior,'error',true);
} finally {
  await rm(temp,{recursive:true,force:true,maxRetries:15,retryDelay:150});
}
