import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const appVersion = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8')).version;
export const releasePage = 'https://github.com/HD27085/dota2-cn-lookup/releases';
const latestApi = 'https://api.github.com/repos/HD27085/dota2-cn-lookup/releases/latest';
const assetHosts = new Set(['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com']);
export const maxAssetSize = 256 * 1024 * 1024;
const metadataLimit = 512 * 1024;
const agent = `Dota2-CN-Tool/${appVersion}`;
const stableVersion = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

export class UpdateError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

export function compareVersions(a, b) {
  if (!stableVersion.test(a) || !stableVersion.test(b)) throw new UpdateError('无法识别软件版本号。');
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return Math.sign(left[i] - right[i]);
  return 0;
}

export function parseRelease(data) {
  const tag = /^v(\d+\.\d+\.\d+)$/.exec(data?.tag_name ?? '');
  if (!tag || !stableVersion.test(tag[1]) || data.draft !== false || data.prerelease !== false || !Array.isArray(data.assets)) {
    throw new UpdateError('GitHub 未返回可识别的正式版本。');
  }
  const version = tag[1];
  const name = `Dota2-CN-Tool-${tag[0]}-win-x64.exe`;
  const url = `${releasePage}/download/${tag[0]}/${name}`;
  const matches = data.assets.filter(a => a?.name === name);
  const candidate = matches.length === 1 ? matches[0] : null;
  const valid = candidate?.state === 'uploaded' && candidate.browser_download_url === url
    && Number.isSafeInteger(candidate.size) && candidate.size >= 2 && candidate.size <= maxAssetSize
    && /^sha256:[0-9a-f]{64}$/i.test(candidate.digest ?? '');
  const asset = valid ? { url, size: candidate.size, digest: candidate.digest.slice(7).toLowerCase() } : null;
  return { version, releaseUrl: `${releasePage}/tag/${tag[0]}`, asset };
}

async function readMetadata(response) {
  if (!response.body) throw new UpdateError('GitHub 的版本信息为空。');
  const chunks = [];
  let size = 0;
  for await (const chunk of Readable.fromWeb(response.body)) {
    size += chunk.length;
    if (size > metadataLimit) throw new UpdateError('GitHub 返回的版本信息过大。');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new UpdateError('无法读取 GitHub 的版本信息。'); }
}

export async function latestRelease(fetcher = globalThis.fetch) {
  const response = await fetcher(latestApi, { redirect: 'error', signal: AbortSignal.timeout(12000), headers: {
    Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': agent,
  } });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 403 || response.status === 429) throw new UpdateError('GitHub 版本查询暂时受限，请稍后重试。');
    throw new UpdateError(`GitHub 暂时无法提供正式版本信息（HTTP ${response.status}）。`);
  }
  return parseRelease(await readMetadata(response));
}

async function requestAsset(asset, fetcher, signal) {
  let target = new URL(asset.url);
  for (let redirect = 0; redirect < 5; redirect++) {
    const response = await fetcher(target.href, { redirect: 'manual', signal,
      headers: { 'User-Agent': agent, 'Accept-Encoding': 'identity' } });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel().catch(() => {});
    const location = response.headers.get('location');
    if (!location) break;
    try { target = new URL(location, target); } catch { break; }
    if (target.username || target.password || target.hash || !assetHosts.has(target.origin)) {
      throw new UpdateError('更新下载跳转到了非 GitHub 发布资产地址，已取消。');
    }
  }
  throw new UpdateError('GitHub 发布资产下载跳转异常。');
}

export async function downloadRelease(asset, destination, { fetcher = globalThis.fetch, progress = () => {}, verifying = () => {} } = {}) {
  const signal = AbortSignal.timeout(300000);
  const response = await requestAsset(asset, fetcher, signal);
  const header = response.headers.get('content-length');
  if (response.status !== 200 || !response.body || (header !== null && Number(header) !== asset.size)) {
    await response.body?.cancel().catch(() => {});
    throw new UpdateError('未取得完整的 GitHub Windows 安装包。');
  }
  const hash = createHash('sha256');
  let size = 0, prefix = Buffer.alloc(0);
  const meter = new Transform({ transform(chunk, _encoding, callback) {
    size += chunk.length;
    if (size > asset.size) return callback(new UpdateError('更新包大小与发布记录不符。'));
    if (prefix.length < 2) prefix = Buffer.concat([prefix, chunk.subarray(0, 2 - prefix.length)]);
    hash.update(chunk);
    progress(size);
    callback(null, chunk);
  } });
  await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(destination, { flags: 'wx' }), { signal });
  verifying();
  if (size !== asset.size || prefix.toString('ascii') !== 'MZ' || hash.digest('hex') !== asset.digest) {
    throw new UpdateError('更新包未通过大小或 SHA-256 校验，当前软件未被替换。');
  }
}

function explain(error, stage) {
  if (error instanceof UpdateError) return error.message;
  if (['ENOSPC', 'EDQUOT'].includes(error?.code)) return '更新需要更多可用磁盘空间，当前软件未被替换。';
  if (['EACCES', 'EPERM', 'EROFS'].includes(error?.code)) return '无法写入当前 EXE 所在文件夹。请将程序移到可写的文件夹再试。';
  return stage === 'check' ? '无法连接 GitHub 检查更新，请检查网络后重试。' : '更新下载或准备失败，当前软件未被替换。请检查网络或手动下载。';
}

export function createUpdater({ version = appVersion, fetcher = (...args) => globalThis.fetch(...args), install = null,
  onRestart = () => {}, rollback = false } = {}) {
  let release = null, downloaded = 0, checkedAt = 0, pendingCheck;
  let phase = rollback ? 'error' : 'idle';
  let error = rollback ? '更新未完成，已重新启动原版本。可稍后重试或手动下载。' : null;
  const automatic = typeof install === 'function';
  const busy = () => ['downloading', 'verifying', 'restarting'].includes(phase);
  function status() {
    return { currentVersion: version, automatic, phase, latest: release && {
      version: release.version, releaseUrl: release.releaseUrl, size: release.asset?.size ?? null,
    }, downloaded, error };
  }
  function check() {
    if (busy()) return status();
    if (pendingCheck) return pendingCheck;
    if (phase !== 'error' && Date.now() - checkedAt < 2000) return status();
    phase = 'checking'; error = null; downloaded = 0;
    pendingCheck = latestRelease(fetcher).then(data => {
      release = data;
      phase = compareVersions(data.version, version) > 0 ? 'available' : 'current';
    }).catch(cause => {
      phase = 'error'; error = explain(cause, 'check'); release = null;
    }).then(status).finally(() => { pendingCheck = undefined; checkedAt = Date.now(); });
    return pendingCheck;
  }
  function begin(requested) {
    if (!automatic) throw new UpdateError('源码版不会自动替换文件，请前往 GitHub 下载新版。', 409);
    if (pendingCheck || busy()) throw new UpdateError('已有检查或更新正在进行。', 409);
    if (!release?.asset || !['available', 'error'].includes(phase) || release.version !== requested || compareVersions(requested, version) <= 0) {
      throw new UpdateError('没有与确认版本匹配的可信 Windows 更新包，请重新检查。', 409);
    }
    const chosen = release;
    phase = 'downloading'; error = null; downloaded = 0;
    void Promise.resolve().then(() => install(chosen, destination => downloadRelease(chosen.asset, destination, {
      fetcher, progress: count => { downloaded = count; }, verifying: () => { phase = 'verifying'; },
    }))).then(() => { phase = 'restarting'; onRestart(); }).catch(cause => {
      phase = 'error'; error = explain(cause, 'install');
    });
    return status();
  }
  return { status, check, begin };
}
