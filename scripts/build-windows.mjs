import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const assets = ['dota.mjs', 'sources.mjs', 'hero-aliases.mjs', 'stats.mjs', 'updater.mjs', 'update-windows.mjs', 'index.html', 'style.css', 'theme.js', 'app.js'];

export async function buildWindows({ runtime, runtimeLicense, output, launcher = new URL('./windows-launch.mjs', import.meta.url),
  packageFile = join(root, 'package.json') }) {
  const { version } = JSON.parse(await readFile(packageFile, 'utf8'));
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw new Error('需要明确的正式软件版本号');
  const destination = resolve(output ?? join(root, 'dist', `Dota2-CN-Tool-v${version}-win-x64.exe`));
  const workspace = join(root, 'node_modules');
  await mkdir(workspace, { recursive: true });
  const stage = await mkdtemp(join(workspace, '.sea-build-'));
  try {
    await copyFile(launcher, join(stage, 'launch.mjs'));
    const compiled = join(stage, 'package.exe');
    const config = {
      main: 'launch.mjs', mainFormat: 'module', output: compiled,
      useVfs: true, execArgvExtension: 'none', disableExperimentalSEAWarning: true,
      assets: { ...Object.fromEntries(assets.map(s => [s, join(root, s)])), 'package.json': resolve(packageFile),
        'NODE-LICENSE.txt': resolve(runtimeLicense) },
    };
    await writeFile(join(stage, 'sea-config.json'), JSON.stringify(config));
    await new Promise((resolveBuild, reject) => {
      const child = spawn(resolve(runtime), ['--build-sea', 'sea-config.json'], { cwd: stage, stdio: 'inherit' });
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolveBuild() : reject(new Error(`SEA 构建失败（${code}）`)));
    });
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(compiled, destination, constants.COPYFILE_EXCL);
    return destination;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , runtime, runtimeLicense] = process.argv;
  if (!runtime || !runtimeLicense || process.argv.length !== 4) {
    console.error('用法：node scripts/build-windows.mjs <Windows x64 Node 26 node.exe> <对应的 Node LICENSE>');
    process.exitCode = 1;
  } else {
    console.log(await buildWindows({ runtime, runtimeLicense }));
  }
}
