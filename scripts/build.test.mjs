import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { applicationAssets } from './build-windows.mjs';

test('SEA 清单保留源码相对路径，自动发现新增模块并排除测试和无关文件', async t => {
  const base = await mkdtemp(join(tmpdir(), 'dota-sea-assets-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const original = await applicationAssets(base);
  const include = ['scheduler.mjs', 'stats/ranks.mjs', 'stats/shared/query.mjs', 'frontend/api.js', 'frontend/views/hero.js'];
  const exclude = ['other.mjs', 'stats/rows.test.mjs', 'stats/test/sample.mjs', 'frontend/view.spec.js',
    'frontend/.cache/view.js', 'frontend/node_modules/dep/index.js', 'frontend/test.json', 'dist/old.js'];
  for (const name of [...include, ...exclude]) {
    const path = join(base, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, name);
  }
  const bundled = await applicationAssets(base);
  assert.deepEqual(Object.keys(bundled), [...Object.keys(original), ...include].sort());
  for (const name of include) assert.equal(await readFile(bundled[name], 'utf8'), name);
});

test('当前项目的 SEA 应用资源均可读取，测试包可单独指定版本和许可证', async () => {
  const bundled = await applicationAssets();
  assert.ok(bundled['dota.mjs'] && bundled['index.html'] && bundled['app.js']);
  for (const name of ['scheduler.mjs', 'stats/common.mjs', 'stats/ranks.mjs', 'stats/builds.mjs', 'stats/lineup.mjs',
    'frontend/hero-panels.js', 'frontend/images.js', 'frontend/metrics.js', 'frontend/update.js']) {
    assert.ok(bundled[name], `SEA 缺少生产模块：${name}`);
  }
  assert.equal(bundled['package.json'], undefined);
  assert.equal(bundled['NODE-LICENSE.txt'], undefined);
  for (const path of Object.values(bundled)) await readFile(path);
});
