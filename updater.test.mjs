import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { makeServer } from './dota.mjs';
import { appVersion, compareVersions, createUpdater, downloadRelease, parseRelease, releasePage } from './updater.mjs';

const sample = Buffer.from('MZ test executable bytes');
const sum = bytes => createHash('sha256').update(bytes).digest('hex');
const makeRelease = (v = '1.10.0', bytes = sample) => {
  const name = `Dota2-CN-Tool-v${v}-win-x64.exe`;
  return { tag_name: `v${v}`, draft: false, prerelease: false, assets: [{ name, state: 'uploaded',
    size: bytes.length, browser_download_url: `${releasePage}/download/v${v}/${name}`, digest: `sha256:${sum(bytes)}` }] };
};

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dota2-update-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(predicate) {
  for (let i = 0; i < 150; i++) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error('状态未在规定时间更新');
}

test('正式版本按数字比较；资产必须来自固定仓库并带有 SHA-256', () => {
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('2.0.0', '2.0.0'), 0);
  assert.equal(compareVersions('1.0.1', '2.0.0'), -1);
  for (const invalid of ['01.2.3', '1.3', '1.2.3-preview', 'v1.3.0', '1.3.0\n']) assert.throws(() => compareVersions(invalid, '1.3.0'));
  const good = makeRelease();
  assert.deepEqual(parseRelease(good), {version:'1.10.0', releaseUrl:`${releasePage}/tag/v1.10.0`, asset:{url:good.assets[0].browser_download_url, size:sample.length, digest:sum(sample)}});
  for (const bad of [{...good, draft:true}, {...good, prerelease:true}, {...good, tag_name:'v1.10.0-preview.1'}]) assert.throws(() => parseRelease(bad));
  for (const bad of [{digest:null}, {browser_download_url:'https://example.com/other.exe'}, {state:'new'}, {size:Infinity}]) {
    assert.equal(parseRelease({...good, assets:[{...good.assets[0], ...bad}]}).asset, null);
  }
  assert.equal(parseRelease({...good, assets:[...good.assets, ...good.assets]}).asset, null);
});

test('下载只允许 GitHub CDN，逐字节核对长度、MZ 和摘要', async t => {
  const dir = await sandbox(t);
  const { asset } = parseRelease(makeRelease());
  const cdn = 'https://release-assets.githubusercontent.com/example';
  const redirect = url => new Response(null,{status:302,headers:{Location:url}});
  const seen = [], counts = [];
  let verifying = false;
  const path = join(dir,'next.exe');
  await downloadRelease(asset,path,{fetcher:async (url,options)=>{
    assert.equal(options.redirect,'manual'); seen.push(url);
    return url===asset.url ? redirect(cdn) : new Response(sample,{headers:{'Content-Length':String(sample.length)}});
  },progress:n=>counts.push(n),verifying:()=>{verifying=true;}});
  assert.deepEqual(seen,[asset.url,cdn]); assert.equal(counts.at(-1),sample.length); assert.equal(verifying,true);
  assert.deepEqual(await readFile(path),sample);
  const denied = join(dir,'denied.exe');
  for (const url of ['http://release-assets.githubusercontent.com/example','https://example.org/file','https://release-assets.githubusercontent.com.evil.invalid/example','https://private@objects.githubusercontent.com/file']) {
    let calls = 0;
    await assert.rejects(downloadRelease(asset,denied,{fetcher:async()=>{calls++;return redirect(url);}}),/非 GitHub/);
    assert.equal(calls,1);
  }
  const badFiles = [Buffer.from('MZ'),Buffer.concat([sample,sample]),Buffer.alloc(sample.length,1),Buffer.from(sample).fill(0,3,4)];
  for (const [i, bytes] of badFiles.entries()) {
    await assert.rejects(downloadRelease(asset,join(dir,`bad-${i}.exe`),{fetcher:async()=>new Response(bytes)}),/校验|大小/);
  }
});

test('检查不降级、合并并发，未安装时不会写入文件或触发下载', async () => {
  let calls=0;
  const old=createUpdater({version:'3.0.0',fetcher:async()=>{calls++;return Response.json(makeRelease());}});
  assert.equal(old.status().phase,'idle'); assert.equal(calls,0);
  const [a,b]=await Promise.all([old.check(),old.check()]);
  assert.equal(a.phase,'current'); assert.deepEqual(a,b); assert.equal(calls,1);
  assert.throws(()=>old.begin('1.10.0'),/源码版/);
  let installs=0;
  const noExe=createUpdater({version:'1.4.0',fetcher:async()=>Response.json({...makeRelease(),assets:[]}),install:()=>{installs++;}});
  assert.equal((await noExe.check()).latest.size,null);
  assert.throws(()=>noExe.begin('1.10.0'),/没有/); assert.equal(installs,0);
});

test('安装只采用已确认的版本，校验失败不会发起重启', async t => {
  const dir=await sandbox(t);
  for (const valid of [false,true]) {
    const path=join(dir,`${valid}.exe`); let restarts=0;
    const service=createUpdater({version:'1.4.0',fetcher:async url=>url.endsWith('/latest')?Response.json(makeRelease()):new Response(valid?sample:Buffer.from('MZ not the same asset')),
      install:async (_rel,download)=>{await download(path);},onRestart:()=>{restarts++;}});
    assert.equal((await service.check()).phase,'available');
    assert.throws(()=>service.begin('1.10.1'),/没有/);
    assert.equal(service.begin('1.10.0').phase,'downloading');
    assert.throws(()=>service.begin('1.10.0'),/进行/);
    await waitFor(()=>['error','restarting'].includes(service.status().phase));
    assert.equal(restarts,valid?1:0);
    assert.equal(service.status().phase,valid?'restarting':'error');
    if (!valid) assert.match(service.status().error,/校验/);
  }
});

test('本机更新路由只接受持专用头的同源 POST，GET 状态不联网', async t => {
  let calls=0;
  const updater=createUpdater({fetcher:async()=>{calls++;return Response.json(makeRelease());}});
  const server=makeServer({updater}).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});
  const root=`http://127.0.0.1:${server.address().port}`;
  const req=(path, opts)=>fetch(`${root}/api/update/${path}`,opts);
  assert.equal((await (await req('status')).json()).currentVersion,appVersion);
  assert.equal((await req('check')).status,405);
  assert.equal((await req('check',{method:'POST',headers:{'X-Dota2-Update':'1'}})).status,403);
  assert.equal((await req('check',{method:'POST',headers:{Origin:root}})).status,403);
  assert.equal((await req('check',{method:'POST',headers:{Origin:'http://example.test','X-Dota2-Update':'1'}})).status,403);
  assert.equal((await req('install?version=1.10.0',{method:'POST',headers:{Origin:root,'X-Dota2-Update':'1','Sec-Fetch-Site':'cross-site'}})).status,403);
  assert.equal(calls,0);
  const opts={method:'POST',headers:{Origin:root,'X-Dota2-Update':'1','Sec-Fetch-Site':'same-origin'}};
  const checked=await req('check',opts);
  assert.equal(checked.headers.get('cache-control'),'no-store'); assert.equal((await checked.json()).latest.version,'1.10.0');
  assert.equal(calls,1);
  assert.equal((await req('install?version=1.10.0&version=3.0.0',opts)).status,400);
  assert.equal((await req('install?version=1.10.0',opts)).status,409);
});
