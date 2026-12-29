import { readFile } from 'node:fs/promises';
import { createWriteStream, openSync } from 'node:fs';
import { Console } from 'node:console';
import { main } from './dota.mjs';
import { appVersion } from './updater.mjs';
import { acknowledgeWindowsRestart, applyWindowsUpdate, prepareWindowsUpdate, rollbackEnv } from './update-windows.mjs';

const args = process.argv.slice(2);
if (process.platform === 'win32' && args[0] === '--serve' && process.env.DOTA2_RESTART_PID_FILE) {
  // Detached restart owns a new console, not the exiting parent's stdio handles.
  // Reconnect server messages to that console; a missing console must not block startup.
  try {
    const output = createWriteStream(null, { fd: openSync('CONOUT$', 'w') });
    output.on('error', () => {});
    globalThis.console = new Console({ stdout: output, stderr: output });
  } catch { /* retain the original console when output is redirected/unavailable */ }
}
try {
  if (args[0] === '--apply-software-update' && args.length === 1) {
    await applyWindowsUpdate();
  } else if (args[0] === '--licenses') {
    process.stdout.write(await readFile(new URL('./NODE-LICENSE.txt', import.meta.url), 'utf8'));
  } else if (args[0] === '--help' || args[0] === '-h') {
    console.log(`Dota 2 中文查询工具 v${appVersion} | Windows x64 独立版
  双击启动 · 在网页顶部「检查更新」检查软件版本
  --serve                  只启动本机服务，不打开浏览器
  --serve --open           同双击启动
  蓝猫                     查询英雄；可加 --json
  --rank 传奇              查询段位榜
  --refresh [斧王]         检查 Dota 2 补丁，可刷新指定英雄
  --licenses               查看内置 Node.js 及第三方许可`);
  } else {
    if (args[0] === '--serve') await acknowledgeWindowsRestart();
    await main(args.length ? args : ['--serve', '--open'], {
      installUpdate: process.platform === 'win32' && process.arch === 'x64' ? prepareWindowsUpdate : null,
      rollback: process.env[rollbackEnv] === '1',
    });
  }
} catch (error) {
  console.error(error.message);
  if (error.suggestions?.length) console.error(`候选：${error.suggestions.map(h => `${h.zh} (${h.en})`).join('、')}`);
  process.exitCode = 1;
}
