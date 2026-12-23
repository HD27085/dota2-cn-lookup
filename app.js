(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const form = $('hero-search');
  const input = $('search-query');
  const menu = $('suggestion-menu');
  const options = $('hero-suggestions');
  const rankPicker = $('rank-picker');
  const rankResults = $('rank-results');
  const refreshButton = $('refresh-button');
  const skillPreferenceKey = 'dota2-field-guide:skill-mode';
  const lineupDraftKey = 'dota2-field-guide:lineup';
  const lineupSides = ['radiant', 'dire'];
  const lineupLabels = { radiant: '天辉', dire: '夜魇' };
  const lineupSize = 5;
  const lineupSlots = { radiant: [], dire: [] };
  let lineupPoolButtons = [];
  const rankNames = ['', '先锋', '卫士', '中军', '统帅', '传奇', '万古流芳', '超凡入圣', '冠绝一世'];
  const counts = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const state = {
    route: { view: 'home' }, controller: null, refreshController: null, lastRank: 1,
    catalog: [], catalogStatus: 'loading', catalogPatch: null, catalogVersion: 0, routePatch: null,
    skillMode: loadSkillPreference(), editVersion: 0, composing: false, combo: { matches: [], active: -1, dismissed: false },
    lineup: { draft: loadLineupDraft(), heroes: new Map(), selected: null, dragged: null, poolFocus: null,
      revision: 0, generation: 0, submitted: null, result: null, phase: 'idle', error: '' },
  };

  function loadSkillPreference() {
    try {
      return window.localStorage.getItem(skillPreferenceKey) === 'detailed' ? 'detailed' : 'simple';
    } catch {
      return 'simple';
    }
  }

  function updateSkillMode(mode, remember = false) {
    state.skillMode = mode;
    const simple = mode === 'simple';
    $('skills-mode-simple').setAttribute('aria-pressed', String(simple));
    $('skills-mode-detailed').setAttribute('aria-pressed', String(!simple));
    $('hero-skills-simple').hidden = !simple;
    $('hero-skills-detailed').hidden = simple;
    if (remember && state.route.view === 'hero') renderSkillPanels();
    if (remember) {
      try { window.localStorage.setItem(skillPreferenceKey, mode); } catch { /* Keep the session preference. */ }
    }
  }

  function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function icon(name) {
    const node = document.createElementNS(SVG_NS, 'svg');
    const use = document.createElementNS(SVG_NS, 'use');
    node.setAttribute('class', 'icon');
    node.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', `#icon-${name}`);
    node.append(use);
    return node;
  }

  const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const array = value => Array.isArray(value) ? value : [];
  const text = value => typeof value === 'string' ? value.trim() : '';
  const identifier = value => Number.isFinite(value) ? String(value) : text(value);
  const message = value => text(value) || text(value?.message) || text(value?.error);
  const fold = value => text(value).normalize('NFKC').toLowerCase();
  const compact = value => value.replace(/[\p{P}\p{Z}\s]/gu, '');

  function numeric(value) {
    if (typeof value !== 'number' && !text(value)) return null;
    const result = Number(value);
    return Number.isFinite(result) ? result : null;
  }

  function statistic(value, max = Infinity) {
    const number = numeric(value);
    return number !== null && number >= 0 && number <= max ? number : null;
  }

  function asRank(value) {
    const rank = statistic(value, 8);
    return Number.isInteger(rank) && rank >= 1 ? rank : null;
  }

  function countText(value) {
    const count = statistic(value);
    return count === null ? '—' : counts.format(count);
  }

  function rateText(value) {
    const rate = statistic(value, 100);
    return rate === null ? '—' : `${counts.format(rate)}%`;
  }

  function timeText(value) {
    const seconds = numeric(value);
    if (seconds === null) return '—';
    const rounded = Math.round(Math.abs(seconds));
    const sign = rounded && seconds < 0 ? '-' : '';
    return `${sign}${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, '0')}`;
  }

  function addSampleFlag(node, value) {
    const sample = statistic(value);
    if (sample === null || sample === 0 || sample >= 20) return;
    if (node.querySelector?.('.sample-flag')) return;
    const flag = element('span', 'sample-flag', '小样本');
    flag.title = '样本少于 20 场，比例可能受个别对局影响';
    node.append(' ', flag);
  }

  function webUrl(value, relative = false) {
    const raw = text(value);
    if (!raw) return '';
    try {
      const url = relative ? new URL(raw, document.baseURI) : new URL(raw);
      return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
    } catch {
      return '';
    }
  }

  const pictureObserver = typeof window.IntersectionObserver === 'function' ? new window.IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) {
      const image = entry.target;
      pictureObserver.unobserve(image);
      if (image.dataset.src) image.src = image.dataset.src;
    }
  }, { rootMargin: '96px' }) : null;

  function picture(container, fallback, src, lazy = false) {
    if (pictureObserver) for (const node of Array.from(container.children || [])) {
      if (node.tagName === 'IMG' || node.tag === 'img') pictureObserver.unobserve(node);
    }
    container.replaceChildren(icon(fallback));
    const url = webUrl(src, true);
    if (!url) return;
    const image = element('img');
    image.alt = '';
    image.decoding = 'async';
    image.addEventListener('error', () => image.remove(), { once: true });
    if (lazy) {
      image.loading = 'lazy';
      image.fetchPriority = 'low';
      if (pictureObserver) {
        image.dataset.src = url;
        container.append(image);
        pictureObserver.observe(image);
        return;
      }
    }
    image.src = url;
    container.append(image);
  }

  class ApiError extends Error {
    constructor(status, data, fallback = '') {
      super(message(data?.error) || fallback || `HTTP ${status}`);
      this.status = status;
      this.data = data;
      this.detail = message(data?.error) || fallback;
    }
  }

  async function getJson(path, signal, method = 'GET') {
    const response = await fetch(path, {
      method, headers: { Accept: 'application/json' }, cache: 'no-store', signal,
    });
    if (response.status === 204) return null;
    let data;
    try {
      data = await response.json();
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ApiError(response.status, null, response.ok ? '接口未返回有效的 JSON。' : '');
    }
    if (!response.ok) throw new ApiError(response.status, data);
    return data;
  }

  const queryOf = hero => text(hero?.zh) || text(hero?.en) || text(hero?.slug) || identifier(hero?.id);
  const nameOf = hero => text(hero?.zh) || text(hero?.en) || text(hero?.slug) || `英雄 ${identifier(hero?.id)}`;
  const englishOf = hero => fold(hero?.en) === fold(nameOf(hero)) ? '' : text(hero?.en);

  function distinctHeroes(value) {
    const seen = new Set();
    return array(value).filter(hero => {
      if (!isRecord(hero) || !queryOf(hero)) return false;
      const id = identifier(hero.id);
      const key = id ? `id:${id}` : `name:${fold(text(hero.slug) || queryOf(hero))}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function heroAliases(hero) {
    const seen = new Set([fold(hero.zh), fold(hero.en), fold(hero.slug), '']);
    return array(hero.aliases).map(text).filter(alias => {
      const key = fold(alias);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function readPatch(value) {
    if (typeof value === 'string' && text(value)) return { name: text(value) };
    return isRecord(value) && (text(value.name) || text(value.url) || identifier(value.since)) ? value : null;
  }

  function patchDate(value) {
    const label = text(value);
    const date = typeof value === 'number'
      ? new Date(value < 1e11 ? value * 1000 : value)
      : /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(label) ? new Date(label) : null;
    if (!date || !Number.isFinite(date.getTime())) return label;
    const format = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    return `${format.format(date)}（北京时间）`;
  }

  function updatePatch() {
    const patch = state.routePatch || state.catalogPatch;
    const url = webUrl(patch?.url);
    const date = patchDate(patch?.since);
    const value = text(patch?.name) || (url ? '版本说明' : state.catalogStatus === 'loading' ? '待加载' : '未知');
    const link = $('patch-link');
    $('patch-badge').classList.toggle('has-patch', Boolean(text(patch?.name) || url));
    $('patch-name').textContent = value;
    $('patch-name').hidden = Boolean(url);
    $('patch-link-name').textContent = value;
    link.hidden = !url;
    if (url) {
      link.href = url;
      link.setAttribute('aria-label', `在原站查看版本 ${value}（新窗口）`);
    } else {
      link.removeAttribute('href');
    }
    const dateText = date ? `${patch?.conservative === true ? '补丁起算（保守口径）' : '版本起始'}：${date}` : '';
    $('patch-badge').title = dateText;
    $('patch-since').textContent = dateText;
    $('patch-since').hidden = !dateText;
  }

  const heroNameKey = value => fold(value).replace(/[\s\p{P}\p{S}]/gu, '').replace(/^npcdotahero/, '');

  function searchIndex(heroes) {
    return heroes.map(hero => ({
      hero,
      keys: [
        ...[hero.zh, hero.en, hero.slug].map(value => ({ value, alias: false })),
        ...array(hero.aliases).map(value => ({ value, alias: true })),
      ].flatMap(({ value, alias }) => {
        const key = heroNameKey(value);
        return key ? [{ value: text(value), alias, key }] : [];
      }),
    }));
  }

  function catalogMatches(query, limit = 7) {
    const term = heroNameKey(query);
    if (!term) return [];
    if (/^\d+$/.test(term)) return state.catalog.filter(({ hero }) => identifier(hero.id) === term)
      .map(({ hero }) => ({ hero, score: 0, alias: '' })).slice(0, limit);
    // Keep these ranks in step with the server's findHeroes.
    return state.catalog.flatMap(({ hero, keys }) => {
      let best;
      for (const { key, alias, value } of keys) {
        const score = (key === term ? 0 : key.startsWith(term) ? 2 : key.includes(term) ? 4 : Infinity) + Number(alias);
        if (Number.isFinite(score) && (!best || score < best.score)) best = { hero, score, alias: alias ? value : '' };
      }
      return best ? [best] : [];
    }).sort((a, b) => a.score - b.score || Number(a.hero.id) - Number(b.hero.id)).slice(0, limit);
  }

  function queryButton(hero, className) {
    const button = element('button', className, nameOf(hero));
    button.type = 'button';
    button.dataset.query = queryOf(hero);
    if (className && englishOf(hero)) button.append(element('span', '', englishOf(hero)));
    return button;
  }

  function renderQuickHeroes(heroes) {
    if (!heroes.length) return;
    const featured = ['invoker', 'nevermore', 'axe', 'stormspirit', 'phantomassassin'];
    const byName = new Map(heroes.flatMap(hero => [hero.en, hero.slug].filter(text).map(key => [compact(fold(key)), hero])));
    const selected = [...new Set([...featured.map(key => byName.get(key)).filter(Boolean), ...heroes])].slice(0, 5);
    const container = $('quick-heroes');
    if (container.contains(document.activeElement)) return;
    container.replaceChildren(...selected.map(hero => queryButton(hero)));
  }

  function applyCatalog(heroes, patch) {
    const records = distinctHeroes(heroes);
    state.catalogPatch = patch;
    state.catalog = searchIndex(records);
    state.catalogStatus = records.length ? 'ready' : 'empty';
    state.lineup.heroes = new Map();
    for (const hero of records) {
      const id = Number(hero.id);
      if (Number.isSafeInteger(id) && id > 0 && !state.lineup.heroes.has(id)) state.lineup.heroes.set(id, hero);
    }
    renderQuickHeroes(records);
    updateCatalogStatus();
  }

  function updateCatalogStatus() {
    const note = $('catalog-note');
    note.hidden = state.catalogStatus === 'ready';
    note.textContent = state.catalogStatus === 'empty'
      ? '英雄目录暂无内容，仍可输入名字直接查询。'
      : '暂时无法加载英雄目录，仍可输入名字直接查询。';
    updatePatch();
    if (state.route.view === 'lineup') {
      renderLineupPool();
      renderLineupSlots();
      renderLineupResults();
    }
    if (document.activeElement === input && !state.combo.dismissed && !state.composing) updateSuggestions();
  }

  async function loadCatalog() {
    const version = state.catalogVersion;
    try {
      const data = await getJson('/api/catalog');
      if (version !== state.catalogVersion) return;
      if (!Array.isArray(data?.heroes)) throw new Error('Invalid catalog');
      applyCatalog(data.heroes, readPatch(data.patch));
    } catch {
      if (version !== state.catalogVersion) return;
      state.catalogStatus = 'failed';
      updateCatalogStatus();
    }
  }

  function closeSuggestions(dismiss = false) {
    if (dismiss) state.combo.dismissed = true;
    state.combo.matches = [];
    state.combo.active = -1;
    menu.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    options.replaceChildren();
  }

  function updateSuggestions() {
    closeSuggestions();
    const matches = catalogMatches(input.value);
    if (!matches.length) return;
    state.combo.matches = matches;
    const entries = matches.map(({ hero, alias }, index) => {
      const entry = element('li', 'suggestion-option');
      entry.id = `hero-option-${index}`;
      entry.dataset.index = String(index);
      entry.setAttribute('role', 'option');
      entry.setAttribute('aria-selected', 'false');
      const names = element('span');
      names.append(element('strong', 'suggestion-name', nameOf(hero)));
      if (englishOf(hero)) names.append(element('span', 'suggestion-en', englishOf(hero)));
      entry.append(names);
      if (alias) entry.append(element('span', 'suggestion-alias', `别名：${alias}`));
      return entry;
    });
    options.replaceChildren(...entries);
    menu.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }

  function moveSelection(direction) {
    if (menu.hidden) updateSuggestions();
    const length = state.combo.matches.length;
    if (!length) return false;
    const previous = state.combo.active;
    state.combo.active = previous < 0 ? (direction > 0 ? 0 : length - 1) : (previous + direction + length) % length;
    if (previous >= 0) options.children[previous].setAttribute('aria-selected', 'false');
    const current = options.children[state.combo.active];
    current.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', current.id);
    current.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return true;
  }

  function selectSuggestion(index) {
    const selected = state.combo.matches[index]?.hero;
    if (selected) lookup(queryOf(selected));
  }

  function validateSearch(value = '') {
    $('search-validation').hidden = !value;
    $('search-validation').textContent = value;
    if (value) {
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', 'search-validation');
    } else {
      input.removeAttribute('aria-invalid');
      input.removeAttribute('aria-describedby');
    }
  }

  function notice(value, warning = false) {
    const node = element('p', warning ? 'notice is-warning' : 'notice');
    node.append(icon('alert'), element('span', '', value));
    return node;
  }

  function empty(value) {
    const node = element('p', 'empty-state');
    node.append(icon('alert'), element('span', '', value));
    return node;
  }

  function loader() {
    const node = element('span', 'loader');
    node.setAttribute('aria-hidden', 'true');
    return node;
  }

  function showScreen(screen) {
    $('hero-spotlight').hidden = screen === 'lineup';
    $('landing').hidden = screen !== 'home';
    $('lookup-feedback').hidden = screen !== 'feedback';
    $('hero-view').hidden = screen !== 'hero';
    $('rank-view').hidden = screen !== 'board';
    $('lineup-view').hidden = screen !== 'lineup';
    for (const id of ['nav-board', 'nav-heroes', 'nav-lineup']) $(id).removeAttribute('aria-current');
    $(screen === 'board' ? 'nav-board' : screen === 'lineup' ? 'nav-lineup' : 'nav-heroes').setAttribute('aria-current', 'page');
  }

  function showFeedback(title, detail, { suggestions = [], retry = false, pending = false } = {}) {
    $('feedback-icon').replaceChildren(pending ? loader() : icon('alert'));
    $('feedback-title').textContent = title;
    $('feedback-message').textContent = detail;
    $('lookup-feedback').setAttribute('aria-busy', String(pending));
    $('retry-lookup').hidden = !retry;
    const picks = distinctHeroes(suggestions);
    const list = $('feedback-suggestions');
    list.hidden = !picks.length;
    list.replaceChildren(...picks.map(hero => queryButton(hero, 'suggestion-chip')));
    showScreen('feedback');
    announce(title);
  }

  function announce(value) {
    $('route-status').textContent = value;
  }

  function focusResult(node, intent) {
    if (!intent || intent.version !== state.editVersion) return;
    const active = document.activeElement;
    if (active && active !== intent.active && active !== document.body) return;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: 'start' });
  }

  function padRank(rank) {
    const marker = element('span', 'rank-marker');
    marker.setAttribute('aria-hidden', 'true');
    const button = element('button', `rank-${rank}`);
    button.type = 'button';
    return { marker, button };
  }

  function numberCell(value, sample = false) {
    const cell = element('td', 'number-cell', countText(value));
    if (statistic(value) === null) cell.classList.add('missing');
    if (sample) addSampleFlag(cell, value);
    return cell;
  }

  function rateTrack(rate) {
    const track = element('span', 'rate-track');
    const fill = element('span', 'rate-fill');
    fill.style.inlineSize = `${rate}%`;
    track.setAttribute('aria-hidden', 'true');
    track.append(fill);
    return track;
  }

  function rateCell(value) {
    const cell = element('td', 'rate-cell');
    const rate = statistic(value, 100);
    if (rate === null) {
      cell.textContent = '—';
      cell.classList.add('missing');
      return cell;
    }
    const tone = rate > 50 ? 'is-up' : rate < 50 ? 'is-down' : 'is-neutral';
    const wrap = element('div', `rate ${tone}`);
    wrap.append(element('span', '', rateText(rate)), rateTrack(rate));
    cell.append(wrap);
    return cell;
  }

  function tableFor(label, columns) {
    const table = element('table', 'stats-table');
    const caption = element('caption', 'sr-only', label);
    const head = element('thead');
    const headings = element('tr');
    for (const [name, className] of columns) {
      const cell = element('th', className, name);
      cell.scope = 'col';
      headings.append(cell);
    }
    head.append(headings);
    const body = element('tbody');
    table.append(caption, head, body);
    return { table, body };
  }

  function renderRankStats(ranks) {
    const container = $('hero-ranks');
    const rows = new Map();
    for (const row of array(ranks?.rows)) {
      const rank = asRank(row?.rank);
      if (rank === null || rows.has(rank)) continue;
      rows.set(rank, row);
      if (text(row.label)) rankNames[rank] = text(row.label);
    }
    const error = message(ranks?.error);
    const note = message(ranks?.note);
    if (error) container.append(notice(`段位数据提示：${error}`, true));
    if (note) container.append(notice(note));
    if (!rows.size && !error) container.append(notice('暂没有可用的段位统计。'));
    const { table, body } = tableFor('各段位胜场、样本和胜率', [['段位'], ['胜场', 'number-cell'], ['样本', 'number-cell'], ['胜率']]);
    for (let rank = 1; rank <= 8; rank += 1) {
      const data = rows.get(rank);
      const row = element('tr');
      const label = element('th');
      label.scope = 'row';
      const { marker, button } = padRank(rank);
      button.classList.add('rank-name-button');
      button.append(marker, element('span', '', rankNames[rank]), icon('arrow'));
      button.setAttribute('aria-label', `查看${rankNames[rank]}榜单`);
      button.addEventListener('click', () => openBoard(rank));
      label.append(button);
      row.append(label, numberCell(data?.wins), numberCell(data?.picks, true), rateCell(data?.rate));
      body.append(row);
    }
    container.append(table, element('p', 'panel-copy', '— 表示暂无数据。'));
  }

  const skillName = skill => text(skill?.name) || (identifier(skill?.id) ? `技能 ${identifier(skill.id)}` : '未知技能');
  const hasSkill = skill => isRecord(skill) && (text(skill.name) || identifier(skill.id));
  const byPopularity = (a, b) => (statistic(b.count) ?? -1) - (statistic(a.count) ?? -1)
    || (statistic(b.rate, 100) ?? -1) - (statistic(a.rate, 100) ?? -1);

  function skillPoints(builds) {
    return array(builds?.skills).flatMap(entry => {
      const point = statistic(entry?.point);
      return Number.isInteger(point) && point >= 1 ? [{ entry, point }] : [];
    }).sort((a, b) => a.point - b.point);
  }

  function appendSkillSteps(steps, records) {
    for (const { point, skill, detail } of records) {
      const item = element('li');
      const label = element('div');
      label.append(element('span', '', String(point)), ' ', element('bdi', '', skillName(skill)));
      item.append(label);
      if (detail) item.append(element('small', 'simple-step-rate', detail));
      steps.append(item);
    }
  }

  function renderSimpleSkills(builds) {
    const container = $('hero-skills-simple');
    const route = array(builds?.routes).filter(value => {
      const skills = array(value?.skills);
      return skills.length >= 10 && skills.slice(0, 10).every(hasSkill);
    }).sort(byPopularity)[0];
    const card = element('div', 'route-card');
    const heading = element('p', 'route-title');
    const steps = element('ol', 'route-steps simple-steps');
    if (route) {
      const sample = statistic(builds?.routeSample);
      const detail = sample === null ? `采用 ${countText(route.count)} 场` : `采用 ${countText(route.count)} / ${countText(sample)} 场`;
      heading.append(element('strong', '', '最常见的前 10 次完整路线'), element('span', '', detail), element('span', 'usage-rate', rateText(route.rate)));
      addSampleFlag(heading, sample);
      steps.setAttribute('aria-label', '最常见完整加点顺序');
      appendSkillSteps(steps, route.skills.slice(0, 10).map((skill, index) => ({ skill, point: index + 1 })));
    } else {
      const common = skillPoints(builds).flatMap(({ entry, point }) => {
        if (point > 10) return [];
        const skill = array(entry.choices).filter(hasSkill).sort(byPopularity)[0];
        if (!skill) return [];
        return [{ point, skill, detail: `${countText(skill.count)} / ${countText(entry.total)} 场 · ${rateText(skill.rate)}` }];
      });
      if (!common.length) {
        container.append(empty('暂无前 10 次加点或完整路线数据。'));
        return;
      }
      const warning = notice('没有可用的前 10 次完整路线；下列为前 10 次中各次可用记录的最常见选择，不是同一条加点路线。', true);
      warning.classList.add('simple-fallback');
      container.append(warning);
      heading.append(element('strong', '', '每次最常见的选择'));
      steps.setAttribute('aria-label', '每次加点的独立首选');
      appendSkillSteps(steps, common);
    }
    card.append(heading, steps);
    container.append(card);
  }

  function renderSkills(builds) {
    const container = $('hero-skills');
    const points = skillPoints(builds);
    if (!points.length) {
      container.append(empty('暂无逐次加点数据。'));
      return;
    }
    const list = element('ol', 'skill-list');
    for (const { entry, point } of points) {
      const row = element('li', 'skill-row');
      const label = element('div', 'skill-point');
      label.append(element('strong', '', `第 ${point} 点`), element('span', '', `样本 ${countText(entry.total)}`));
      row.append(label);
      const choices = array(entry.choices).filter(hasSkill);
      if (choices.length) {
        const choiceList = element('ul', 'skill-choices');
        for (const choice of choices) {
          const card = element('li', 'skill-choice');
          const detail = element('div', 'skill-choice-detail');
          const count = countText(choice.count);
          const rate = statistic(choice.rate, 100);
          detail.append(element('span', '', count === '—' ? '次数 —' : `${count} 次`), element('span', 'usage-rate', rateText(rate)));
          card.append(element('strong', '', skillName(choice)), detail);
          if (rate !== null) card.append(rateTrack(rate));
          choiceList.append(card);
        }
        row.append(choiceList);
      } else {
        row.append(empty('暂无此点的技能分布。'));
      }
      list.append(row);
    }
    container.append(list);
  }

  function renderRoutes(builds) {
    const container = $('hero-routes');
    const routes = array(builds?.routes).filter(isRecord);
    if (!routes.length) {
      container.append(empty('暂无常见加点路线。'));
      return;
    }
    const list = element('ol', 'route-list');
    routes.forEach((route, index) => {
      const card = element('li', 'route-card');
      const title = element('p', 'route-title');
      title.append(element('strong', '', `路线 ${index + 1}`), element('span', '', `样本 ${countText(route.count)}`), element('span', 'usage-rate', rateText(route.rate)));
      card.append(title);
      const skills = array(route.skills);
      if (skills.length) {
        const steps = element('ol', 'route-steps');
        skills.forEach((skill, step) => {
          const item = element('li');
          item.append(element('span', '', String(step + 1)), element('bdi', '', skillName(skill)));
          steps.append(item);
        });
        card.append(steps);
      } else {
        card.append(empty('暂无路线详情。'));
      }
      list.append(card);
    });
    container.append(list);
  }

  function itemCard(item) {
    const card = element('li', 'item-card');
    const heading = element('div', 'item-heading');
    const image = element('span', 'item-image');
    picture(image, 'item', item.image, true);
    heading.append(image, element('strong', '', text(item.name) || identifier(item.key) || '未知装备'));
    const stats = element('dl', 'item-statline');
    for (const [label, value] of [
      ['购入场次', countText(item.count)], ['累计购入率', rateText(item.rate)], ['首购中位时间', timeText(item.median)],
    ]) {
      const pair = element('div');
      const datum = element('dd', value === '—' ? 'missing' : '', value);
      if (label === '首购中位时间' && value !== '—') datum.title = `${item.median} 秒`;
      pair.append(element('dt', '', label), datum);
      stats.append(pair);
    }
    card.append(heading, stats);
    return card;
  }

  function equipmentCard(item, index, sample) {
    const card = element('li', 'item-card');
    const heading = element('div', 'item-heading');
    const image = element('span', 'item-image');
    picture(image, 'item', item.image, true);
    if (index !== null) heading.append(element('span', 'plan-step-number', String(index + 1)));
    heading.append(image, element('strong', '', text(item.name) || identifier(item.key)));
    card.append(heading);
    if (index === null) {
      const detail = element('p', 'plan-step-detail');
      detail.append(`购入 ${countText(item.count)} / ${countText(sample)} 场 · `, element('strong', 'plan-item-rate', rateText(item.rate)));
      card.append(detail);
    }
    const time = timeText(item.median);
    const timing = element('p', 'plan-step-detail', `首购中位：${time}`);
    if (time !== '—') timing.title = `${item.median} 秒`;
    card.append(timing);
    return card;
  }

  function renderEquipmentPlans(plans, hero) {
    const link = $('pro-builds-link');
    const url = webUrl(hero.proBuildsUrl) || webUrl(hero.proUrl);
    link.hidden = !url;
    if (url) link.href = url;
    else link.removeAttribute('href');

    const container = $('hero-equipment-plans');
    const hasItem = item => isRecord(item) && (text(item.name) || identifier(item.key));
    const sample = statistic(plans?.sample);
    const note = message(plans?.note);
    if (note) container.append(notice(note));
    if (sample !== null) {
      const coverage = element('p', 'plan-metrics', `有效购买日志：${countText(sample)} 场`);
      addSampleFlag(coverage, sample);
      container.append(coverage);
    }

    function panel(heading, english) {
      const section = element('section', 'equipment-plan');
      const header = element('header');
      header.append(element('h4', '', heading), element('span', 'plan-english', english));
      section.append(header);
      container.append(section);
      return section;
    }

    const corePanel = panel('核心装备路线', 'Core Item Progression');
    const core = plans?.core;
    const steps = array(core?.steps).filter(hasItem);
    if (steps.length) {
      const routeSample = statistic(core.sample);
      const detail = element('p', 'plan-metrics');
      detail.append(`采用此顺序 ${countText(core.count)} / ${countText(routeSample)} 场 · `, element('strong', '', rateText(core.rate)));
      addSampleFlag(detail, routeSample);
      const grid = element('ol', 'item-grid');
      grid.setAttribute('aria-label', '核心装备购入顺序');
      grid.append(...steps.map((item, index) => equipmentCard(item, index)));
      corePanel.append(detail, grid);
    } else {
      corePanel.append(empty('暂无足够的购买记录形成核心装备路线。'));
    }

    const situationalPanel = panel('情境装备', 'Situational Items');
    const items = array(plans?.situational).filter(hasItem);
    if (items.length) {
      const grid = element('ul', 'item-grid');
      grid.append(...items.map(item => equipmentCard(item, null, sample)));
      situationalPanel.append(grid);
    } else {
      situationalPanel.append(empty('暂无可用的情境装备记录。'));
    }
  }

  function renderItems(builds) {
    const container = $('hero-items');
    const periods = array(builds?.items).filter(isRecord);
    if (!periods.length) {
      container.append(empty('暂无分时装备数据。'));
      return;
    }
    const list = element('ul', 'item-periods');
    periods.forEach((period, index) => {
      const card = element('li', 'item-period');
      const heading = element('div', 'item-period-heading');
      const sample = element('p', 'item-period-total', '样本 ');
      sample.append(element('strong', '', countText(period.total)));
      addSampleFlag(sample, period.total);
      const label = text(period.label);
      const periodName = /^\d+:\d{2}$/.test(label) ? `${label} 前` : label;
      heading.append(element('h4', '', periodName || `时段 ${index + 1}`), sample);
      card.append(heading);
      const items = array(period.items).filter(isRecord);
      if (items.length) {
        const grid = element('ul', 'item-grid');
        grid.replaceChildren(...items.slice(0, 14).map(itemCard));
        card.append(grid);
        if (items.length > 14) {
          const more = element('details', 'item-more');
          const moreGrid = element('ul', 'item-grid');
          moreGrid.replaceChildren(...items.slice(14).map(itemCard));
          more.append(element('summary', '', `更多装备（${counts.format(items.length - 14)} 件）`), moreGrid);
          card.append(more);
        }
      } else {
        card.append(empty('此时段暂无装备记录。'));
      }
      list.append(card);
    });
    container.append(list);
  }

  function renderModule(id, render, fallback) {
    const container = $(id);
    container.replaceChildren();
    try {
      render();
    } catch {
      container.replaceChildren(empty(fallback));
    }
  }

  function renderProfile(hero, fromRank) {
    $('hero-title').textContent = nameOf(hero);
    $('hero-english').textContent = englishOf(hero);
    $('hero-english').hidden = !englishOf(hero);
    picture($('hero-portrait'), 'brand', hero.image);
    const aliases = heroAliases(hero);
    const tags = $('hero-aliases');
    tags.hidden = !aliases.length;
    tags.replaceChildren(element('span', 'alias-label', '别名'), ...aliases.map(alias => element('span', 'alias-tag', alias)));
    const links = $('hero-links');
    links.replaceChildren();
    for (const [label, rawUrl] of [['Dota 2 官网', hero.officialUrl], ['职业数据原站', hero.proUrl]]) {
      const url = webUrl(rawUrl);
      if (!url) continue;
      const link = element('a', 'outline-button', label);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.append(icon('external'));
      links.append(link);
    }
    links.hidden = !links.children.length;
    $('back-to-board').hidden = !fromRank;
    $('back-to-board-label').textContent = fromRank ? `返回${rankNames[fromRank]}榜单` : '';
  }

  function renderHero(data, route) {
    const builds = data.builds;
    renderProfile(data.hero, route.fromRank);
    const sample = $('build-sample');
    sample.textContent = '加点与出装样本 ';
    sample.append(element('strong', '', countText(builds?.sample)));
    addSampleFlag(sample, builds?.sample);
    const notes = $('build-notes');
    const note = message(builds?.note);
    const error = message(builds?.error);
    notes.replaceChildren();
    if (error) notes.append(notice(`加点与装备数据提示：${error}`, true));
    if (note) notes.append(notice(note));
    notes.hidden = !notes.children.length;
    $('lookup-feedback').setAttribute('aria-busy', 'false');
    showScreen('hero');
    renderDeferredHero(data);
  }

  let heroPaint = 0;
  let heroData = null;
  const paintedHeroModules = new Set();
  function renderHeroModule(id, data, lazyRender, fallback) {
    if (paintedHeroModules.has(id)) return;
    paintedHeroModules.add(id);
    renderModule(id, () => lazyRender(), fallback);
  }
  function renderDeferredHero(data) {
    paintedHeroModules.clear();
    heroData = data;
    for (const id of ['hero-ranks', 'hero-skills-simple', 'hero-skills', 'hero-routes', 'hero-equipment-plans', 'hero-items']) $(id).replaceChildren();
    const ticket = ++heroPaint;
    const schedule = window.requestAnimationFrame || (callback => setTimeout(callback, 0));
    const current = () => ticket === heroPaint && heroData === data && state.route.view === 'hero';
    schedule(() => {
      if (!current()) return;
      // Let the hero header and search result paint before building the data panels.
      schedule(() => {
        if (!current()) return;
        renderHeroModule('hero-ranks', data, () => renderRankStats(data.ranks), '暂时无法显示段位数据。');
        if (state.skillMode === 'simple') renderHeroModule('hero-skills-simple', data, () => renderSimpleSkills(data.builds), '暂时无法显示简易加点。');
        else {
          renderHeroModule('hero-skills', data, () => renderSkills(data.builds), '暂时无法显示逐次加点数据。');
          renderHeroModule('hero-routes', data, () => renderRoutes(data.builds), '暂时无法显示常见加点路线。');
        }
        renderHeroModule('hero-equipment-plans', data, () => renderEquipmentPlans(data.builds?.equipmentPlans, data.hero), '暂时无法显示核心路线与情境装备。');
        renderHeroModule('hero-items', data, () => renderItems(data.builds), '暂时无法显示分时装备数据。');
      });
    });
  }

  function renderSkillPanels() {
    if (!heroData || state.route.view !== 'hero') return;
    const builds = heroData.builds;
    if (state.skillMode === 'simple') {
      renderHeroModule('hero-skills-simple', heroData, () => renderSimpleSkills(builds), '暂时无法显示简易加点。');
    } else {
      renderHeroModule('hero-skills', heroData, () => renderSkills(builds), '暂时无法显示逐次加点数据。');
      renderHeroModule('hero-routes', heroData, () => renderRoutes(builds), '暂时无法显示常见加点路线。');
    }
  }

  async function fetchHero(route, signal, intent) {
    try {
      const data = await getJson(`/api/lookup?${new URLSearchParams({ q: route.q })}`, signal);
      if (signal.aborted) return;
      if (!isRecord(data?.hero) || !queryOf(data.hero)) throw new ApiError(200, data, '接口未返回可用的英雄信息。');
      state.routePatch = readPatch(data.patch);
      updatePatch();
      renderHero(data, route);
      announce(`已打开${nameOf(data.hero)}的英雄详情。`);
      focusResult($('hero-title'), intent);
    } catch (error) {
      if (signal.aborted) return;
      const { status, data, detail } = error;
      if (status === 404) {
        showFeedback('未找到该英雄', detail || `未找到「${route.q}」。请检查名称，或尝试英文名和其他别名。`, { suggestions: data?.suggestions });
      } else if (status === 409) {
        showFeedback('别名匹配到多位英雄', detail || `请在匹配项中选择一位英雄，或使用准确的英雄名称查询。`, { suggestions: data?.suggestions });
      } else {
        showFeedback('暂时无法查询英雄', detail || '请检查本地 API 是否可用，再重试查询。', { retry: true });
      }
      focusResult($('feedback-title'), intent);
    }
  }

  const rankButtons = Array.from({ length: 8 }, (_, index) => {
    const rank = index + 1;
    const { marker, button } = padRank(rank);
    const label = element('span');
    button.append(marker, label);
    button.addEventListener('click', () => {
      if (state.route.view !== 'board' || state.route.rank !== rank) openBoard(rank, false);
    });
    rankPicker.append(button);
    return { button, label, rank };
  });

  function updateRankPicker(rank) {
    for (const entry of rankButtons) {
      entry.label.textContent = rankNames[entry.rank];
      entry.button.setAttribute('aria-pressed', String(entry.rank === rank));
    }
  }

  function renderBoard(data, rank) {
    if (text(data?.label)) rankNames[rank] = text(data.label);
    updateRankPicker(rank);
    const rows = array(data?.rows).filter(row => isRecord(row?.hero) && queryOf(row.hero));
    const heading = element('p', 'board-summary');
    heading.append(element('strong', '', `${rankNames[rank]}榜单`), element('span', '', `${counts.format(rows.length)} 位英雄`));
    rankResults.replaceChildren(heading);
    const note = message(data?.note);
    if (note) rankResults.append(notice(note));
    if (!rows.length) {
      rankResults.append(empty('该段位暂无榜单数据，可切换其他段位或直接查询英雄。'));
      return;
    }
    const { table, body } = tableFor(`${rankNames[rank]}榜单`, [['序位'], ['英雄'], ['胜场', 'number-cell'], ['样本', 'number-cell'], ['胜率']]);
    rows.forEach((data, index) => {
      const row = element('tr');
      const hero = element('th');
      hero.scope = 'row';
      const button = element('button', 'board-hero-button', nameOf(data.hero));
      button.type = 'button';
      if (englishOf(data.hero)) button.append(element('small', '', englishOf(data.hero)));
      button.addEventListener('click', () => lookup(queryOf(data.hero), rank));
      hero.append(button);
      row.append(element('td', 'ordinal', String(index + 1).padStart(2, '0')), hero, numberCell(data.wins), numberCell(data.picks, true), rateCell(data.rate));
      body.append(row);
    });
    rankResults.append(table, element('p', 'panel-copy', '— 表示暂无数据。'));
  }

  async function fetchRank(route, signal) {
    const { rank } = route;
    try {
      const data = await getJson(`/api/rank?rank=${rank}`, signal);
      if (signal.aborted) return;
      state.routePatch = readPatch(data?.patch);
      updatePatch();
      renderBoard(data, rank);
      announce(`${rankNames[rank]}榜单已加载。`);
    } catch (error) {
      if (signal.aborted) return;
      if ([404, 405, 501].includes(error.status)) {
        rankResults.replaceChildren(empty(`${rankNames[rank]}暂未提供榜单数据，可切换段位或直接查询英雄。`));
        announce(`${rankNames[rank]}暂未提供榜单数据。`);
      } else {
        const retry = element('button', 'outline-button board-retry', '重试榜单');
        retry.type = 'button';
        retry.addEventListener('click', () => openBoard(rank));
        rankResults.replaceChildren(notice(error.detail || `${rankNames[rank]}榜单暂时无法加载，请稍后重试。`, true), retry);
        announce('榜单暂时无法加载。');
      }
    } finally {
      if (!signal.aborted) rankResults.removeAttribute('aria-busy');
    }
  }

  function loadLineupDraft() {
    let stored;
    try { stored = JSON.parse(window.localStorage.getItem(lineupDraftKey)); } catch { /* Start with empty slots. */ }
    const seen = new Set();
    const draft = { rank: Number.isInteger(stored?.rank) && stored.rank >= 1 && stored.rank <= 7 ? stored.rank : null,
      mode: stored?.mode === 'pro' ? 'pro' : 'any' };
    for (const side of lineupSides) {
      draft[side] = Array.from({ length: lineupSize }, (_, index) => {
        const id = stored?.[side]?.[index];
        if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) return null;
        seen.add(id);
        return id;
      });
    }
    if (stored?.mode === 'position') saveLineupDraft(draft);
    return draft;
  }

  function saveLineupDraft(draft) {
    try { window.localStorage.setItem(lineupDraftKey, JSON.stringify(draft)); } catch { /* In-page draft is still kept. */ }
  }

  function lineupSnapshot() {
    const { draft } = state.lineup;
    const snapshot = { rank: draft.mode === 'pro' ? null : draft.rank, mode: draft.mode, size: 0 };
    for (const side of lineupSides) {
      const filled = draft[side].filter(id => id !== null);
      snapshot.size += filled.length;
      snapshot[side] = filled.sort((a, b) => a - b);
    }
    snapshot.key = JSON.stringify([snapshot.mode, snapshot.radiant, snapshot.dire, snapshot.rank]);
    return snapshot;
  }

  function lineupParams(snapshot) {
    const params = new URLSearchParams();
    for (const side of lineupSides) if (snapshot[side].length) params.set(side, snapshot[side].join(','));
    if (snapshot.mode === 'pro') params.set('scope', 'pro');
    else if (snapshot.rank !== null) params.set('rank', String(snapshot.rank));
    return params;
  }

  function lineupLocation(id) {
    if (id === null) return null;
    for (const side of lineupSides) {
      const index = state.lineup.draft[side].indexOf(id);
      if (index >= 0) return { side, index };
    }
    return null;
  }

  function lineupHeroName(id) {
    return nameOf(state.lineup.heroes.get(id) || { id });
  }

  function lineupPortrait(node, id) {
    const hero = state.lineup.heroes.get(id);
    const slug = text(hero?.slug);
    const url = text(hero?.image) || (slug ? `https://cdn.cloudflare.steamstatic.com/apps/dota2/images/dota_react/heroes/${encodeURIComponent(slug)}.png` : '');
    picture(node, id === null ? 'lineup' : 'brand', url, true);
    const image = node.querySelector('img');
    if (image) image.draggable = false;
  }

  function chooseLineupHero(id) {
    const lineup = state.lineup;
    lineup.selected = lineup.selected === id ? null : id;
    $('lineup-selection').textContent = lineup.selected === null
      ? '已取消点选。'
      : `已点选${lineupHeroName(id)}，请选择目标槽位。`;
    renderLineupSlots();
    updateLineupPoolButtons();
  }

  function changeLineup(change, announcement) {
    const lineup = state.lineup;
    const before = lineupSnapshot();
    change(lineup.draft);
    const after = lineupSnapshot();
    if (before.key !== after.key) {
      lineup.revision += 1;
      if (state.route.view === 'lineup') {
        state.controller?.abort();
        state.controller = null;
        state.routePatch = null;
        updatePatch();
      }
      lineup.submitted = null;
      lineup.result = null;
      lineup.error = '';
      lineup.phase = after.size ? 'dirty' : 'idle';
    }
    lineup.selected = null;
    saveLineupDraft(lineup.draft);
    $('lineup-selection').textContent = announcement;
    renderLineupSlots();
    updateLineupPoolButtons();
    renderLineupResults();
  }

  function lineupSlotLabel(side, index) {
    return `${lineupLabels[side]}槽位 ${index + 1}`;
  }

  function putLineupHero(id, side, index) {
    const source = lineupLocation(id);
    if ((!source && !state.lineup.heroes.has(id)) || (source?.side === side && source.index === index)) return false;
    const replaced = state.lineup.draft[side][index];
    const destination = lineupSlotLabel(side, index);
    const action = source && replaced !== null ? '已交换至' : '已放入';
    const note = !source && replaced !== null ? `，替换了${lineupHeroName(replaced)}` : '';
    changeLineup(draft => {
      if (source) draft[source.side][source.index] = replaced;
      draft[side][index] = id;
    }, `${lineupHeroName(id)}${action}${destination}${note}。`);
    return true;
  }

  function clickLineupSlot(side, index) {
    const id = state.lineup.draft[side][index];
    const selected = state.lineup.selected;
    if (selected !== null && selected !== id && putLineupHero(selected, side, index)) return;
    if (id !== null) chooseLineupHero(id);
    else $('lineup-selection').textContent = '请先从英雄池或已选槽位点选一位英雄。';
  }

  function startLineupDrag(event, id) {
    if (id === null || !event.dataTransfer) {
      event.preventDefault();
      return;
    }
    state.lineup.dragged = id;
    event.dataTransfer.effectAllowed = lineupLocation(id) ? 'move' : 'copy';
    // Set a native drag payload, but accept drops only from this page's current drag.
    event.dataTransfer.setData('text/plain', String(id));
  }

  function finishLineupDrag() {
    state.lineup.dragged = null;
    for (const side of lineupSides) for (const { button } of lineupSlots[side]) button.classList.remove('is-drop-target');
  }

  function setupLineupSlots() {
    for (const side of lineupSides) {
      for (let index = 0; index < lineupSize; index += 1) {
        const item = element('li', 'lineup-slot');
        const button = element('button', 'lineup-slot-button');
        const portrait = element('span', 'lineup-hero-image');
        const slotName = element('span', 'lineup-hero-label');
        const number = element('span', 'lineup-slot-number', String(index + 1).padStart(2, '0'));
        number.setAttribute('aria-hidden', 'true');
        const remove = element('button', 'lineup-remove', '移除');
        button.type = remove.type = 'button';
        button.append(number, portrait, slotName);
        item.append(button, remove);
        $(`lineup-${side}`).append(item);
        lineupSlots[side].push({ button, portrait, slotName, remove, id: undefined, hero: undefined });
        button.addEventListener('click', () => clickLineupSlot(side, index));
        button.addEventListener('dragstart', event => startLineupDrag(event, state.lineup.draft[side][index]));
        button.addEventListener('dragend', finishLineupDrag);
        remove.addEventListener('click', () => {
          const id = state.lineup.draft[side][index];
          if (id === null) return;
          button.focus();
          changeLineup(draft => { draft[side][index] = null; }, `已从${lineupLabels[side]}移除${lineupHeroName(id)}。`);
        });
        item.addEventListener('dragover', event => {
          const id = state.lineup.dragged;
          if (id === null || id === state.lineup.draft[side][index]) return;
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = lineupLocation(id) ? 'move' : 'copy';
          button.classList.add('is-drop-target');
        });
        item.addEventListener('dragleave', event => {
          if (!event.relatedTarget || !item.contains(event.relatedTarget)) button.classList.remove('is-drop-target');
        });
        item.addEventListener('drop', event => {
          const id = state.lineup.dragged;
          if (id === null) return;
          event.preventDefault();
          finishLineupDrag();
          putLineupHero(id, side, index);
        });
      }
    }
  }

  function renderLineupSlots() {
    const { draft, heroes, selected } = state.lineup;
    const pro = draft.mode === 'pro';
    $('lineup-mode-any').setAttribute('aria-pressed', String(!pro));
    $('lineup-mode-pro').setAttribute('aria-pressed', String(pro));
    $('lineup-scope-summary').textContent = pro
      ? '统计当前补丁 OpenDota 公开入库的职业或顶级联赛，并非全量。匹配对局中，所选英雄须在指定阵营同场出现，空位不限。结果为整场胜率。'
      : '统计当前补丁标准公开排位：所选英雄须在指定阵营同场出现，其余英雄任意。结果为整场胜率。';
    $('lineup-result-title').textContent = pro ? '当前补丁职业赛事' : '匹配结果';
    $('lineup-pro-source').hidden = !pro;
    const rank = $('lineup-rank');
    rank.disabled = pro;
    rank.value = pro || draft.rank === null ? '' : String(draft.rank);
    $('lineup-rank-detail').textContent = pro ? '职业赛事不按平均勋章筛选；切回公开排位会恢复所选勋章。' : '不是玩家个人勋章。';
    for (const side of lineupSides) {
      lineupSlots[side].forEach((slot, index) => {
        const id = draft[side][index];
        const hero = heroes.get(id);
        const name = id === null ? '空槽' : lineupHeroName(id);
        const label = lineupSlotLabel(side, index);
        if (slot.id !== id || slot.hero !== hero) {
          lineupPortrait(slot.portrait, id);
          slot.id = id;
          slot.hero = hero;
        }
        if (slot.slotName.textContent !== name) slot.slotName.textContent = name;
        slot.button.draggable = id !== null;
        slot.button.classList.toggle('is-empty', id === null);
        slot.button.setAttribute('aria-label', `${label}：${name}`);
        if (id !== null) slot.button.setAttribute('aria-pressed', String(id === selected));
        else slot.button.removeAttribute('aria-pressed');
        slot.remove.hidden = id === null;
        slot.remove.setAttribute('aria-label', `移除${label} 的${name}`);
      });
      $(`lineup-clear-${side}`).disabled = draft[side].every(id => id === null);
    }
    const empty = lineupSnapshot().size === 0;
    $('lineup-swap').disabled = empty;
    $('lineup-clear').disabled = empty;
  }

  function updateLineupPoolButtons() {
    for (const { button, id, badge } of lineupPoolButtons) {
      const side = lineupLocation(id)?.side;
      const name = lineupHeroName(id);
      button.setAttribute('aria-pressed', String(state.lineup.selected === id));
      button.setAttribute('aria-label', side ? `${name}，已在${lineupLabels[side]}` : name);
      badge.hidden = !side;
      badge.className = `lineup-hero-side${side ? ` is-${side}` : ''}`;
      badge.textContent = side ? lineupLabels[side] : '';
    }
  }

  function renderLineupPool() {
    const { lineup } = state;
    const field = $('lineup-pool-search');
    const list = $('lineup-pool-list');
    const status = $('lineup-pool-status');
    const priorFocus = lineupPoolButtons.find(({ button }) => button === document.activeElement)?.id;
    const query = text(field.value);
    if (pictureObserver) for (const { button } of lineupPoolButtons) {
      const image = button.querySelector?.('img');
      if (image) pictureObserver.unobserve(image);
    }
    const heroes = query ? catalogMatches(query, Infinity).map(entry => entry.hero) : state.catalog.map(entry => entry.hero);
    const entries = heroes.filter(hero => lineup.heroes.get(Number(hero.id)) === hero);
    lineupPoolButtons = entries.map(hero => {
      const id = Number(hero.id);
      const item = element('li');
      const button = element('button', 'lineup-hero-pick');
      const portrait = element('span', 'lineup-hero-image');
      const badge = element('span', 'lineup-hero-side');
      badge.setAttribute('aria-hidden', 'true');
      button.type = 'button';
      button.draggable = true;
      lineupPortrait(portrait, id);
      button.append(portrait, element('span', 'lineup-hero-label', nameOf(hero)), badge);
      item.append(button);
      button.addEventListener('click', () => chooseLineupHero(id));
      button.addEventListener('focus', () => setLineupPoolFocus(id));
      button.addEventListener('dragstart', event => startLineupDrag(event, id));
      button.addEventListener('dragend', finishLineupDrag);
      button.addEventListener('keydown', event => {
        const here = lineupPoolButtons.findIndex(entry => entry.id === id);
        const last = lineupPoolButtons.length - 1;
        const offset = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
        const target = event.key === 'Home' ? 0 : event.key === 'End' ? last : offset ? Math.max(0, Math.min(last, here + offset)) : null;
        if (target === null) return;
        event.preventDefault();
        lineupPoolButtons[target]?.button.focus();
      });
      return { button, id, badge, item };
    });
    list.replaceChildren(...lineupPoolButtons.map(entry => entry.item));
    const activeEntry = lineupPoolButtons.find(entry => entry.id === (priorFocus ?? lineup.poolFocus)) || lineupPoolButtons[0];
    setLineupPoolFocus(activeEntry?.id ?? null);
    if (priorFocus != null) (activeEntry?.button || field).focus({ preventScroll: true });
    updateLineupPoolButtons();
    list.setAttribute('aria-busy', String(state.catalogStatus === 'loading'));
    $('lineup-pool-count').textContent = state.catalogStatus === 'ready' ? `${countText(entries.length)} 位` : '';
    status.hidden = entries.length > 0;
    list.hidden = entries.length === 0;
    if (!entries.length) {
      status.textContent = state.catalogStatus === 'loading' ? '正在加载英雄目录…'
        : state.catalogStatus === 'failed' ? '暂时无法加载英雄目录，可点击顶部「一键刷新」重试。'
          : state.catalogStatus !== 'ready' ? '英雄目录暂无内容。' : '没有匹配的英雄，可尝试输入其他名称。';
    }
  }

  function setLineupPoolFocus(id) {
    state.lineup.poolFocus = id;
    for (const entry of lineupPoolButtons) entry.button.tabIndex = entry.id === id ? 0 : -1;
  }

  function clearLineup(side) {
    const focus = lineupSlots[side || 'radiant'][0]?.button;
    focus?.focus();
    changeLineup(draft => {
      for (const key of side ? [side] : lineupSides) draft[key].fill(null);
    }, side ? `已清空${lineupLabels[side]}阵容。` : '已清空双方阵容。');
  }

  function checkLineupData(data, snapshot) {
    const count = value => Number.isSafeInteger(value) && value >= 0;
    const rate = value => typeof value === 'number' && statistic(value, 100) !== null;
    const includesSame = (listed, expected) => Array.isArray(listed) && listed.length === expected.length
      && [...listed].sort((a, b) => a - b).every((id, index) => id === expected[index]);
    if (data?.error) throw new ApiError(200, data);
    if (!isRecord(data) || !readPatch(data.patch) || !includesSame(data.radiant, snapshot.radiant) || !includesSame(data.dire, snapshot.dire)
        || data.rank !== snapshot.rank || !count(data.matches) || !count(data.radiantWins) || !count(data.direWins)
        || data.radiantWins + data.direWins !== data.matches
        || !(data.matches > 0 ? rate(data.radiantRate) && rate(data.direRate) : data.radiantRate === null && data.direRate === null)) {
      throw new Error('接口未返回与本次查询一致的阵容数据。');
    }
    if (snapshot.mode === 'pro' ? data.mode !== 'pro' : data.mode != null && data.mode !== 'any') {
      throw new Error('接口返回了不同统计范围的阵容数据。');
    }
    return data;
  }

  function lineupMatchExamples(examples) {
    if (!Array.isArray(examples)) return null;
    const list = element('ul');
    const seen = new Set();
    for (const example of examples) {
      if (!isRecord(example) || !Number.isSafeInteger(example.id) || example.id <= 0 || seen.has(example.id)
          || typeof example.radiantWon !== 'boolean') continue;
      seen.add(example.id);
      const item = element('li');
      const link = element('a', '', `对局 ${example.id}`);
      link.href = `https://www.opendota.com/matches/${example.id}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      item.append(link, element('span', '', `${text(example.league) || '联赛未标注'} · ${example.radiantWon ? '天辉胜' : '夜魇胜'}`));
      list.append(item);
      if (seen.size === 5) break;
    }
    if (!seen.size) return null;
    const examplesSection = element('div', 'lineup-examples');
    examplesSection.append(element('h3', '', '可核对的对局'), list);
    return examplesSection;
  }

  function renderLineupResults() {
    const result = $('lineup-results');
    const { phase, error, result: data, submitted } = state.lineup;
    const submission = lineupSnapshot();
    const pro = submission.mode === 'pro';
    $('lineup-submit').disabled = submission.size === 0 || phase === 'loading';
    result.setAttribute('aria-busy', String(phase === 'loading'));
    if (phase === 'loading') {
      const row = element('p', 'board-wait');
      row.append(loader(), element('span', '', pro ? '正在查询职业赛事的匹配对局…' : '正在查询当前阵容的匹配对局…'));
      result.replaceChildren(row);
      return;
    }
    if (phase === 'failed') {
      const retry = element('button', 'outline-button lineup-retry', '重试阵容查询');
      retry.type = 'button';
      retry.addEventListener('click', () => { $('lineup-submit').focus(); void submitLineup(); });
      result.replaceChildren(notice(error || '暂时无法读取阵容胜率，请稍后重试。', true), retry);
      return;
    }
    if (!data || !submitted || phase !== 'ready') {
      result.replaceChildren(empty(submission.size ? '尚未查询当前阵容，请点击「查询阵容胜率」。' : '至少选择一位英雄即可查询，任一阵营均可留空。'));
      return;
    }
    const meta = element('p', 'lineup-result-summary');
    const patch = readPatch(data.patch);
    const filter = pro ? '职业赛事' : text(data.label) || (data.rank === null ? '全部样本' : rankNames[data.rank]);
    const scope = [text(patch?.name), filter].filter(Boolean).join(' · ');
    meta.append(element('strong', '', `${countText(data.matches)} 场匹配对局`), element('span', '', scope));
    addSampleFlag(meta, data.matches);
    const teams = element('div', 'lineup-result-teams');
    for (const side of lineupSides) {
      const row = element('div', `lineup-team-result is-${side}`);
      const names = state.lineup.draft[side].filter(id => id !== null).map(lineupHeroName);
      row.append(element('h3', '', lineupLabels[side]), element('p', 'lineup-result-heroes', names.join('、') || '未限制英雄'),
        element('p', 'lineup-rate', rateText(data[`${side}Rate`])), element('p', 'lineup-wins', `胜 ${countText(data[`${side}Wins`])} 场`));
      teams.append(row);
    }
    result.replaceChildren(meta, teams);
    if (data.matches === 0) result.append(empty(pro
      ? '当前收录的职业赛事中没有符合该阵容的对局，无法计算胜率。可以移除部分英雄。'
      : '当前样本中没有符合该阵容的对局。可以移除部分英雄或放宽段位。'));
    else if (data.matches < 20) result.append(notice('样本较少，胜率容易受个别对局影响。', true));
    if (text(data.note)) result.append(element('p', 'lineup-result-note', text(data.note)));
    if (pro && data.matches > 0) {
      const examples = lineupMatchExamples(data.examples);
      if (examples) result.append(examples);
    }
  }

  function applyLineupResult(data) {
    const lineup = state.lineup;
    lineup.phase = 'ready';
    lineup.result = data;
    state.routePatch = readPatch(data.patch);
    updatePatch();
    renderLineupResults();
    announce(data.matches ? `阵容查询完成，匹配 ${countText(data.matches)} 场。` : '当前阵容没有匹配样本。');
  }

  async function submitLineup() {
    if (state.route.view !== 'lineup') return;
    const lineup = state.lineup;
    const snapshot = lineupSnapshot();
    if (!snapshot.size || lineup.phase === 'loading') return;
    state.controller?.abort();
    const controller = new AbortController();
    state.controller = controller;
    const { signal } = controller;
    const route = state.route;
    const generation = ++lineup.generation;
    lineup.submitted = snapshot;
    lineup.phase = 'loading';
    lineup.error = '';
    renderLineupResults();
    announce('正在查询阵容胜率。');
    const current = () => state.route === route && state.controller === controller && !signal.aborted && lineup.generation === generation;
    try {
      const data = await getJson(`/api/lineup?${lineupParams(snapshot)}`, signal);
      if (current()) applyLineupResult(checkLineupData(data, snapshot));
    } catch (error) {
      if (!current()) return;
      lineup.phase = 'failed';
      lineup.error = message(error);
      renderLineupResults();
      announce('阵容胜率暂时无法读取。');
    } finally {
      if (current()) state.controller = null;
    }
  }

  function readRoute() {
    const params = new URL(window.location.href).searchParams;
    if (params.get('view') === 'lineup') return { view: 'lineup' };
    const q = text(params.get('q'));
    const rank = asRank(params.get('rank'));
    if (q) return { view: 'hero', q, fromRank: rank };
    if (rank) return { view: 'board', rank };
    return { view: 'home' };
  }

  function pushRoute(route) {
    const url = new URL(window.location.href);
    url.searchParams.delete('q');
    url.searchParams.delete('rank');
    if (url.searchParams.get('view') === 'lineup') url.searchParams.delete('view');
    if (route.view === 'hero') {
      url.searchParams.set('q', route.q);
      if (route.fromRank) url.searchParams.set('rank', String(route.fromRank));
    } else if (route.view === 'board') {
      url.searchParams.set('rank', String(route.rank));
    } else if (route.view === 'lineup') {
      url.searchParams.set('view', 'lineup');
    }
    if (url.href === window.location.href) return;
    try {
      window.history.pushState(null, '', url.href);
    } catch {
      // Some local-file contexts disallow URL changes; in-page navigation still works.
    }
  }

  function setupSoftwareUpdate() {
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
      } catch (error) {
        problem = error instanceof ApiError ? error.message : '无法连接本机更新服务，请确认工具仍在运行。';
      } finally {
        attention = !dialog.open;
        action = '';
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
        action = 'watch';
        render();
        await watchInstall(target);
        action = 'reload';
        render();
        window.location.reload(); // Refresh this tab without changing its route.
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

  function setRefreshBusy(busy) {
    refreshButton.disabled = busy;
    refreshButton.setAttribute('aria-busy', String(busy));
    $('refresh-button-label').textContent = busy ? '刷新中…' : '一键刷新';
  }

  function showRefreshStatus(label = '', warning = false) {
    const region = $('refresh-status');
    region.hidden = !label;
    region.replaceChildren(...(label ? [notice(label, warning)] : []));
  }

  function cancelRefresh() {
    if (state.refreshController) {
      state.refreshController.abort();
      state.refreshController = null;
      setRefreshBusy(false);
    }
    showRefreshStatus();
  }

  async function refreshPage() {
    if (state.refreshController) return;
    const route = state.route;
    const controller = new AbortController();
    state.refreshController = controller;
    const { signal } = controller;
    const lineup = state.lineup;
    const submitted = route.view === 'lineup' && lineup.submitted?.key === lineupSnapshot().key ? lineup.submitted : null;
    const revision = lineup.revision;
    const generation = lineup.generation;
    const params = submitted ? lineupParams(submitted) : new URLSearchParams();
    if (route.view === 'hero') params.set('q', route.q);
    else if (route.view === 'board') params.set('rank', String(route.rank));
    const query = params.toString();
    const current = () => state.refreshController === controller && state.route === route && !signal.aborted;
    setRefreshBusy(true);
    showRefreshStatus('正在刷新当前页面数据…');
    try {
      const data = await getJson(query ? `/api/refresh?${query}` : '/api/refresh', signal, 'POST');
      if (!current()) return;
      const patch = readPatch(data?.patch);
      const { lookup: heroData, board } = data ?? {};
      if (data?.error) throw new ApiError(200, data);
      if (!patch || !Array.isArray(data?.heroes)) throw new Error('接口未返回版本或英雄目录。');
      if (route.view === 'hero' && (!isRecord(heroData?.hero) || !queryOf(heroData.hero)
          || !isRecord(heroData.ranks) || !isRecord(heroData.builds))) {
        throw new Error('接口未返回完整的英雄详情。');
      }
      if (route.view === 'board' && (asRank(board?.rank) !== route.rank || !Array.isArray(board?.rows))) {
        throw new Error('接口未返回当前段位的榜单。');
      }
      const acceptLineup = submitted && lineup.submitted === submitted && lineup.revision === revision && lineup.generation === generation;
      const lineupData = acceptLineup ? checkLineupData(data.lineup, submitted) : null;
      // A metadata-only lineup refresh must not cancel a newer submitted GET.
      if (route.view !== 'lineup' || lineupData) {
        state.controller?.abort();
        state.controller = null;
        state.routePatch = readPatch(route.view === 'hero' ? heroData.patch : route.view === 'board' ? board.patch : lineupData?.patch);
      }
      state.catalogVersion += 1;
      applyCatalog(data.heroes, patch);
      if (route.view === 'hero') renderHero(heroData, route);
      else if (route.view === 'board') {
        renderBoard(board, route.rank);
        rankResults.removeAttribute('aria-busy');
      } else if (lineupData) applyLineupResult(lineupData);
      const stamp = patchDate(data.refreshedAt);
      const summary = route.view === 'lineup' && !lineupData ? '已刷新版本和英雄目录，未更改当前阵容结果' : '已刷新当前页面数据';
      showRefreshStatus(stamp ? `${summary} · ${stamp}` : `${summary}。`);
    } catch (error) {
      if (!current()) return;
      showRefreshStatus(`刷新失败：${message(error) || '请求未完成'}（已保留页面现有内容）`, true);
    } finally {
      if (state.refreshController === controller) {
        state.refreshController = null;
        setRefreshBusy(false);
      }
    }
  }

  function openRoute(route, { writeUrl = false, focus = false } = {}) {
    heroPaint += 1;
    heroData = null;
    paintedHeroModules.clear();
    const intent = focus ? { active: document.activeElement, version: state.editVersion } : null;
    cancelRefresh();
    finishLineupDrag();
    state.controller?.abort();
    state.controller = null;
    if (state.route.view === 'lineup' && state.lineup.phase === 'loading') {
      state.lineup.phase = state.lineup.result ? 'ready' : 'idle';
    }
    state.route = route;
    state.routePatch = route.view === 'lineup' && state.lineup.phase === 'ready' ? readPatch(state.lineup.result?.patch) : null;
    input.value = route.view === 'hero' ? route.q : '';
    closeSuggestions(true);
    validateSearch();
    updatePatch();
    if (writeUrl) pushRoute(route);
    if (route.view === 'home') {
      showScreen('home');
      announce('英雄查询首页。');
      return;
    }
    if (route.view === 'lineup') {
      showScreen('lineup');
      renderLineupPool();
      renderLineupSlots();
      renderLineupResults();
      announce('阵容胜率页面。');
      focusResult($('lineup-title'), intent);
      return;
    }
    const controller = new AbortController();
    state.controller = controller;
    if (route.view === 'hero') {
      showFeedback('正在查询英雄', `正在读取「${route.q}」的英雄数据…`, { pending: true });
      void fetchHero(route, controller.signal, intent);
      return;
    }
    state.lastRank = route.rank;
    updateRankPicker(route.rank);
    rankResults.setAttribute('aria-busy', 'true');
    const loading = element('p', 'board-wait');
    loading.append(loader(), element('span', '', `正在加载${rankNames[route.rank]}榜单…`));
    rankResults.replaceChildren(loading);
    showScreen('board');
    announce(loading.textContent);
    focusResult($('board-title'), intent);
    void fetchRank(route, controller.signal);
  }

  function lookup(q, fromRank = state.route.view === 'board' ? state.route.rank : state.route.fromRank) {
    const query = text(q);
    if (!query) {
      validateSearch('请输入英雄中文名、英文名或别名。');
      input.focus();
      return;
    }
    openRoute({ view: 'hero', q: query, fromRank }, { writeUrl: true, focus: true });
  }

  function openBoard(rank, focus = true) {
    openRoute({ view: 'board', rank }, { writeUrl: true, focus });
  }

  function onQueryInput() {
    state.editVersion += 1;
    state.combo.dismissed = false;
    validateSearch();
    updateSuggestions();
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!state.composing) lookup(input.value);
  });
  input.addEventListener('input', event => {
    if (!event.isComposing && !state.composing) onQueryInput();
  });
  input.addEventListener('compositionstart', () => {
    state.composing = true;
    state.editVersion += 1;
    closeSuggestions();
  });
  input.addEventListener('compositionend', () => {
    state.composing = false;
    onQueryInput();
  });
  input.addEventListener('focus', () => {
    state.combo.dismissed = false;
    if (!state.composing) updateSuggestions();
  });
  input.addEventListener('blur', () => closeSuggestions());
  input.addEventListener('keydown', event => {
    if (event.isComposing || state.composing || event.keyCode === 229) return;
    if (event.key === 'Escape' && !menu.hidden) {
      event.preventDefault();
      closeSuggestions(true);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (moveSelection(event.key === 'ArrowDown' ? 1 : -1)) event.preventDefault();
    } else if (event.key === 'Enter' && !menu.hidden && state.combo.active >= 0) {
      event.preventDefault();
      selectSuggestion(state.combo.active);
    }
  });
  options.addEventListener('mousedown', event => {
    if (event.target.closest('[role="option"]')) event.preventDefault();
  });
  options.addEventListener('click', event => {
    const option = event.target.closest('[role="option"]');
    if (option) selectSuggestion(Number(option.dataset.index));
  });
  document.addEventListener('pointerdown', event => {
    if (!form.contains(event.target)) closeSuggestions(true);
  });
  for (const id of ['quick-heroes', 'feedback-suggestions']) {
    $(id).addEventListener('click', event => {
      const button = event.target.closest('[data-query]');
      if (button) lookup(button.dataset.query);
    });
  }
  $('retry-lookup').addEventListener('click', () => {
    if (state.route.view === 'hero') lookup(state.route.q);
  });
  $('back-to-board').addEventListener('click', () => {
    if (state.route.fromRank) openBoard(state.route.fromRank);
  });
  for (const id of ['home-button', 'nav-heroes']) {
    $(id).addEventListener('click', () => openRoute({ view: 'home' }, { writeUrl: true }));
  }
  $('nav-board').addEventListener('click', () => {
    if (state.route.view !== 'board') openBoard(state.route.fromRank || state.lastRank);
    else focusResult($('board-title'), { active: document.activeElement, version: state.editVersion });
  });
  $('nav-lineup').addEventListener('click', () => {
    if (state.route.view !== 'lineup') openRoute({ view: 'lineup' }, { writeUrl: true, focus: true });
    else focusResult($('lineup-title'), { active: document.activeElement, version: state.editVersion });
  });
  $('lineup-pool-search').addEventListener('input', event => { if (!event.isComposing) renderLineupPool(); });
  $('lineup-pool-search').addEventListener('compositionend', renderLineupPool);
  $('lineup-view').addEventListener('keydown', event => {
    if (event.key === 'Escape' && state.lineup.selected !== null) {
      event.preventDefault();
      chooseLineupHero(state.lineup.selected);
    }
  });
  for (const mode of ['any', 'pro']) {
    $(`lineup-mode-${mode}`).addEventListener('click', () => {
      if (state.lineup.draft.mode === mode) return;
      finishLineupDrag();
      changeLineup(draft => { draft.mode = mode; }, mode === 'pro' ? '已切换到职业赛事。' : '已切换到公开排位。');
    });
  }
  $('lineup-rank').addEventListener('change', event => {
    if (state.lineup.draft.mode === 'pro') {
      event.target.value = '';
      return;
    }
    const rank = asRank(event.target.value);
    const selected = rank && rank <= 7 ? rank : null;
    changeLineup(draft => { draft.rank = selected; }, selected ? `已按${rankNames[selected]}平均勋章筛选。` : '已切换到全部样本。');
  });
  $('lineup-clear-radiant').addEventListener('click', () => clearLineup('radiant'));
  $('lineup-clear-dire').addEventListener('click', () => clearLineup('dire'));
  $('lineup-clear').addEventListener('click', () => clearLineup());
  $('lineup-swap').addEventListener('click', () => changeLineup(draft => {
    [draft.radiant, draft.dire] = [draft.dire, draft.radiant];
  }, '已交换两边阵容。'));
  $('lineup-submit').addEventListener('click', () => void submitLineup());
  setupLineupSlots();
  window.addEventListener('popstate', () => openRoute(readRoute()));
  refreshButton.addEventListener('click', () => void refreshPage());
  setupSoftwareUpdate();
  $('skills-mode-simple').addEventListener('click', () => updateSkillMode('simple', true));
  $('skills-mode-detailed').addEventListener('click', () => updateSkillMode('detailed', true));

  updateSkillMode(state.skillMode);
  openRoute(readRoute());
  void loadCatalog();
})();
