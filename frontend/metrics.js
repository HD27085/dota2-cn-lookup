const count = value => Number.isSafeInteger(value) && value >= 0;
const format = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });

export function sampleLabels(data, rank = null) {
  const labels = [];
  if (rank === null || rank < 8) {
    const limited = rank === null ? data?.aggregateBounded : data?.bounded;
    const available = Array.isArray(data?.rows) && data.rows.some(row => (rank !== null || row?.rank < 8) && count(row?.picks));
    if (available && typeof limited === 'boolean') {
      labels.push(`平均勋章 · ${limited ? '有限样本' : '全补丁公开样本'}`);
    }
  }
  if (rank === null || rank === 8) {
    const limited = rank === 8 ? data?.bounded : data?.immortalBounded;
    const { matches, failed, limit } = data?.coverage ?? {};
    if (count(matches) && count(failed) && count(limit) && matches + failed <= limit) {
      labels.push(`冠绝 · 个人勋章抽样${limited ? '（有限候选）' : ''}`);
      labels.push(`核验通过 ${matches} / ${matches + failed} 场（上限 ${limit}）`);
      if (failed) labels.push(`${failed} 场未通过或请求失败`);
    }
  }
  return labels;
}

export function runtimeRows(data) {
  const { requests, averageMs, cacheHits, cacheMisses, hitRate, running, queued, cancelled } = data ?? {};
  if (![requests, cacheHits, cacheMisses, running, queued, cancelled].every(count)
      || !(averageMs === null || (Number.isFinite(averageMs) && averageMs >= 0))
      || !(hitRate === null || (Number.isFinite(hitRate) && hitRate >= 0 && hitRate <= 100))) {
    throw new Error('无效的运行数据');
  }
  return [
    ['上游请求', requests], ['平均耗时', averageMs === null ? '—' : `${format.format(averageMs)} ms`],
    ['缓存命中率', hitRate === null ? '—' : `${format.format(hitRate)}%`], ['命中 / 未命中', `${cacheHits} / ${cacheMisses}`],
    ['详情请求中', running], ['详情排队中', queued], ['已取消', cancelled],
  ];
}

export function setupRuntime({ $, element, getJson }) {
  const panel = $('runtime'), reload = $('runtime-reload'), status = $('runtime-status'), list = $('runtime-data');
  let current;
  async function load() {
    if (current || !panel.open) return;
    const controller = new AbortController();
    current = controller;
    reload.disabled = true;
    status.textContent = '正在读取本机运行情况…';
    try {
      const data = await getJson('/api/runtime', controller.signal);
      if (controller.signal.aborted) return;
      list.replaceChildren(...runtimeRows(data).map(([label, value]) => {
        const cell = element('div');
        cell.append(element('dt', '', label), element('dd', '', value));
        return cell;
      }));
      status.textContent = `本次启动以来 · ${new Date().toLocaleTimeString('zh-CN')} 读取`;
    } catch {
      if (!controller.signal.aborted) {
        list.replaceChildren();
        status.textContent = '暂时无法读取运行情况，请稍后重试。';
      }
    } finally {
      if (current === controller) {
        current = null;
        reload.disabled = false;
      }
    }
  }
  panel.addEventListener('toggle', () => {
    if (panel.open) return load();
    current?.abort();
    current = null;
    reload.disabled = false;
  });
  reload.addEventListener('click', load);
}
