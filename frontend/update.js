export function setupSoftwareUpdate({ $, countText, ApiError, isRecord, text, message }) {
  const trigger = $('update-check');
  const dialog = $('update-dialog');
  const close = $('update-close');
  const install = $('update-install');
  const retry = $('update-retry');
  const releaseLink = $('update-release');
  const progress = $('update-progress');
  const region = $('update-status');
  const phases = {
    idle: '等待本机程序报告更新状态…', checking: '正在检查软件更新…', current: '当前已是最新版本。',
    available: '发现新版。', downloading: '正在下载更新…', verifying: '正在校验下载的文件…',
    restarting: '正在重启工具，本机网页服务可能暂时断开…', error: '更新失败。',
  };
  const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
  const sizeText = bytes => bytes < 1024 ? `${countText(bytes)} B`
    : bytes < 1024 * 1024 ? `${countText(bytes / 1024)} KiB` : `${countText(bytes / (1024 * 1024))} MiB`;
  let snapshot = null;
  let action = '';
  let problem = '';
  let reconnecting = false;
  let attention = false;

  function trustedRelease(latest) {
    const version = latest?.version;
    if (typeof version !== 'string' || !/^v?\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i.test(version)) return '';
    const expected = `https://github.com/HD27085/dota2-cn-lookup/releases/tag/${version.startsWith('v') ? version : `v${version}`}`;
    return latest.releaseUrl === expected ? expected : '';
  }

  function canInstall() {
    return !action && !problem && snapshot?.phase === 'available' && !snapshot.error
      && snapshot.automatic && snapshot.latest?.size > 0 && Boolean(trustedRelease(snapshot.latest));
  }

  function render() {
    const latest = snapshot?.latest;
    const href = trustedRelease(latest);
    const installing = Boolean(action && action !== 'check');
    const failure = problem || snapshot?.error || (snapshot?.phase === 'error' ? phases.error : '');
    const label = failure || (action === 'check' ? phases.checking : action === 'start' ? '正在请求本机程序开始更新…'
      : action === 'reload' ? '新版已启动，正在刷新当前页面…' : reconnecting ? '暂时无法连接本机服务，正在等待恢复…'
      : snapshot?.phase === 'current' && latest && snapshot.currentVersion !== latest.version ? '当前软件比 GitHub 公开版更新，无需更新。'
      : phases[snapshot?.phase] || phases.idle);
    $('update-check-label').textContent = installing ? '更新进度' : attention ? '查看更新结果' : '检查更新';
    if (region.textContent !== label) region.textContent = label;
    region.classList.toggle('is-error', Boolean(failure));
    $('update-versions').hidden = !snapshot;
    $('update-current-version').textContent = snapshot?.currentVersion || '—';
    $('update-latest-version').textContent = latest?.version || '—';
    $('update-size').textContent = !latest ? '—' : latest.size > 0 ? sizeText(latest.size) : '无可用 EXE';
    releaseLink.hidden = !href;
    if (href) releaseLink.setAttribute('href', href);
    else releaseLink.removeAttribute('href');
    install.hidden = !canInstall();
    retry.hidden = Boolean(action);

    const downloading = !failure && !reconnecting && action !== 'start' && snapshot?.phase === 'downloading';
    $('update-download').hidden = !downloading;
    if (downloading) {
      if (latest?.size > 0) {
        progress.setAttribute('max', String(latest.size));
        progress.setAttribute('value', String(Math.min(snapshot.downloaded, latest.size)));
      } else {
        progress.removeAttribute('max');
        progress.removeAttribute('value');
      }
      $('update-progress-text').textContent = `已下载 ${sizeText(snapshot.downloaded)}${latest?.size > 0 ? ` / ${sizeText(latest.size)}` : ''}`;
    }
    const help = action === 'reload' ? '将保留当前页面地址。'
      : installing ? '关闭面板不会取消更新；请不要关闭工具的启动终端。'
      : latest && !(latest.size > 0) ? '此发布未提供可用的 Windows x64 EXE，请到 GitHub 发布页查看可用文件。'
      : latest && !href ? '未取得可确认的 GitHub 发布页，不能从此面板安装。'
      : latest && !snapshot.automatic ? '源码版或不支持自动更新的版本，请从 GitHub 发布页手动下载并安装。' : '';
    $('update-help').textContent = help;
    $('update-help').hidden = !help;
  }

  async function request(path, { post = false, signal, accepted = false } = {}) {
    const response = await fetch(`/api/update/${path}`, {
      method: post ? 'POST' : 'GET', cache: 'no-store', signal,
      ...(post ? { headers: { 'X-Dota2-Update': '1' } } : {}),
    });
    let data;
    try {
      data = await response.json();
    } catch (error) {
      // Losing the connection while receiving the body is also a disconnect, not a malformed reply.
      if (signal?.aborted || !(error instanceof SyntaxError)) throw error;
    }
    if (!response.ok) throw new ApiError(response.status, data);
    if ((accepted && response.status !== 202) || !isRecord(data) || !text(data.currentVersion)
      || typeof data.automatic !== 'boolean' || typeof data.phase !== 'string' || !Object.hasOwn(phases, data.phase) || !nonnegativeInteger(data.downloaded)
      || !(data.error === null || typeof data.error === 'string')
      || !(data.latest === null || (isRecord(data.latest) && text(data.latest.version) && typeof data.latest.releaseUrl === 'string'
        && (data.latest.size === null || nonnegativeInteger(data.latest.size))))) {
      throw new ApiError(response.status, null, '本机程序未返回有效的更新状态。');
    }
    return data;
  }

  async function check() {
    if (action) return;
    action = 'check';
    problem = '';
    snapshot = null;
    close.focus();
    render();
    try {
      snapshot = await request('check', { post: true });
      if (['downloading', 'verifying', 'restarting'].includes(snapshot.phase)) {
        await finishInstall(snapshot.latest);
      }
    } catch (error) {
      problem = action === 'check' && !(error instanceof ApiError)
        ? '无法连接本机更新服务，请确认工具仍在运行。' : message(error) || phases.error;
      reconnecting = false;
    } finally {
      attention = !dialog.open;
      if (action !== 'reload') action = '';
      render();
    }
  }

  async function watchInstall(target) {
    let lastResponse = Date.now();
    const deadline = lastResponse + 15 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      try {
        snapshot = { ...await request('status', { signal: AbortSignal.timeout(4000) }), latest: target };
      } catch (error) {
        if (error instanceof ApiError) throw error;
        if (Date.now() - lastResponse >= 25_000) {
          throw new Error('本机服务长时间未恢复。请手动重新启动工具，再刷新此标签页确认版本。');
        }
        reconnecting = true;
        render();
        continue;
      }
      lastResponse = Date.now();
      reconnecting = false;
      if (snapshot.phase === 'error' || snapshot.error) throw new Error(snapshot.error || phases.error);
      if (snapshot.currentVersion === target.version) return;
      render();
    }
    throw new Error('等待更新已超过 15 分钟，网页停止查询状态。若工具仍在更新，请等待；若本机服务未恢复，请手动启动工具。');
  }

  async function finishInstall(target) {
    // Keep the action locked across checks, polling and reload, even with the dialog closed.
    action = 'watch';
    if (!target) throw new Error('无法确认正在安装的目标版本。请检查工具状态，再重试检查更新。');
    if (snapshot.error) throw new Error(snapshot.error);
    render();
    await watchInstall(target);
    action = 'reload';
    render();
    window.location.reload(); // Refresh this tab without changing its route.
  }

  async function startInstall() {
    if (!canInstall()) return;
    const target = snapshot.latest;
    action = 'start';
    close.focus();
    render();
    try {
      const params = new URLSearchParams({ version: target.version });
      snapshot = { ...await request(`install?${params}`, { post: true, accepted: true }), latest: target };
      if (snapshot.phase === 'error' || snapshot.error) throw new ApiError(202, snapshot, phases.error);
      await finishInstall(target);
    } catch (error) {
      problem = action === 'start' && !(error instanceof ApiError)
        ? '无法确认本机是否已接收更新请求。请检查工具状态；若网页无法连接，请手动启动工具。'
        : message(error) || phases.error;
      reconnecting = false;
      attention = !dialog.open;
      action = '';
      render();
    }
  }

  trigger.addEventListener('click', () => {
    if (dialog.open) return;
    dialog.showModal();
    trigger.setAttribute('aria-expanded', 'true');
    close.focus();
    if (!action && !attention) void check();
    else {
      attention = false;
      render();
    }
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { event.preventDefault(); dialog.close(); });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    trigger.setAttribute('aria-expanded', 'false');
    trigger.focus();
  });
  retry.addEventListener('click', () => { if (dialog.open) void check(); });
  install.addEventListener('click', () => { if (dialog.open) void startInstall(); });
}
