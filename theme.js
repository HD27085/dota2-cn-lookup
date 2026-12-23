(() => {
  'use strict';

  const STORE_KEY = 'dota2-field-guide:theme';
  const PRESETS = Object.freeze([
    { id: 'amber', name: '经典琥珀', bg: '#101115', accent: '#f2bd81', text: '#eeece8' },
    { id: 'glacier', name: '冰霜青蓝', bg: '#10161d', accent: '#8ed4eb', text: '#edf3f7' },
    { id: 'forest', name: '翡翠林地', bg: '#101815', accent: '#91d8ab', text: '#eff4ef' },
    { id: 'violet', name: '紫晶秘法', bg: '#16121e', accent: '#c5acef', text: '#f1edf7' },
    { id: 'ember', name: '赤焰战场', bg: '#181214', accent: '#f0a18c', text: '#f6efeb' },
    { id: 'paper', name: '霜白纸页', bg: '#f6f1e7', accent: '#9a4f26', text: '#2b2520' },
  ]);
  const DEFAULT_ID = 'amber';
  const THEME_VARIABLES = ['--bg', '--surface', '--surface-deep', '--surface-raised', '--line', '--line-soft',
    '--text', '--muted', '--quiet', '--accent', '--accent-bright', '--accent-surface',
    '--positive', '--negative', '--accent-ink'];
  const COLOR = /^#[0-9a-f]{6}$/i;
  const defaultColors = () => ({ bg: PRESETS[0].bg, accent: PRESETS[0].accent, text: PRESETS[0].text });

  const rgb = hex => { const n = Number.parseInt(hex.slice(1), 16); return [n >> 16, n >> 8 & 255, n & 255]; };
  const byte = value => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0');
  const hex = channels => `#${channels.map(byte).join('')}`;
  function mix(from, to, weight) {
    const a = rgb(from), b = rgb(to);
    return hex(a.map((value, i) => value + (b[i] - value) * weight));
  }
  function luminance(color) {
    const [r, g, b] = rgb(color).map(value => { const s = value / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  function contrast(a, b) {
    const one = luminance(a), two = luminance(b);
    return (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05);
  }
  function colorsFrom(value) {
    if (!value || typeof value !== 'object') return null;
    const { bg, accent, text } = value;
    return [bg, accent, text].every(color => typeof color === 'string' && COLOR.test(color))
      ? { bg: bg.toLowerCase(), accent: accent.toLowerCase(), text: text.toLowerCase() } : null;
  }
  function readable(colors) {
    if (!colors || !colorsFrom(colors)) return false;
    const value = tokens(colors);
    const panels = [value['--bg'], value['--surface-deep'], value['--surface'], value['--surface-raised'], value['--accent-surface']];
    const textTones = ['--text', '--muted', '--quiet', '--accent', '--accent-bright', '--positive', '--negative'];
    const colorsReadable = textTones.every(name => {
      const backgrounds = name === '--quiet' ? panels.slice(0, 4) : panels; // quiet is never drawn on the accent-tinted surface.
      return backgrounds.every(background => contrast(value[name], background) >= 4.5);
    });
    return colorsReadable
      && contrast(colors.accent, value['--accent-ink']) >= 4.5
      && contrast(value['--accent-bright'], value['--accent-ink']) >= 4.5;
  }
  function findPreset(colors) {
    return PRESETS.find(preset => preset.bg === colors.bg && preset.accent === colors.accent && preset.text === colors.text) || null;
  }
  function readableOn(color, backgrounds) {
    return Math.min(...backgrounds.map(background => contrast(color, background))) >= 4.5;
  }
  function tokens(colors) {
    const { bg, accent, text } = colors;
    const dark = luminance(bg) < 0.32;
    const surface = dark ? mix(bg, text, 0.055) : mix(bg, '#ffffff', 0.60);
    const ink = contrast(accent, '#000000') > contrast(accent, '#ffffff') ? '#17130d' : '#fffaf4';
    const bright = ink === '#17130d' ? mix(accent, '#ffffff', 0.29) : mix(accent, '#000000', 0.17);
    const surfaceDeep = dark ? mix(bg, text, 0.02) : mix(bg, '#ffffff', 0.25);
    const surfaceRaised = dark ? mix(bg, text, 0.095) : mix(bg, '#ffffff', 0.86);
    const accentSurface = mix(surface, accent, dark ? 0.17 : 0.15);
    const backgrounds = [bg, surfaceDeep, surface, surfaceRaised, accentSurface];
    const target = dark ? '#ffffff' : '#000000';
    function statusColor(base) {
      let color = base;
      for (let step = 0; step < 20 && !readableOn(color, backgrounds); step += 1) color = mix(color, target, 0.12);
      return color;
    }
    return {
      '--bg': bg, '--text': text, '--accent': accent,
      '--surface': surface,
      '--surface-deep': surfaceDeep,
      '--surface-raised': surfaceRaised,
      '--line': mix(bg, text, dark ? 0.16 : 0.15),
      '--line-soft': mix(bg, text, 0.08),
      '--muted': mix(bg, text, dark ? 0.74 : 0.72),
      '--quiet': mix(bg, text, dark ? 0.60 : 0.68),
      '--accent-bright': bright,
      '--accent-surface': accentSurface,
      '--positive': statusColor(dark ? '#94d7b9' : '#176b48'),
      '--negative': statusColor(dark ? '#eca49b' : '#9f3530'),
      '--accent-ink': ink,
    };
  }
  function readColors(storage) {
    try {
      const raw = typeof storage?.getItem === 'function' ? storage.getItem(STORE_KEY) : null;
      if (!raw) return defaultColors();
      const colors = colorsFrom(JSON.parse(raw));
      return colors && readable(colors) ? colors : defaultColors();
    } catch { return defaultColors(); }
  }
  function apply(root, doc, colors) {
    const preset = findPreset(colors);
    if (preset?.id === DEFAULT_ID) {
      for (const name of THEME_VARIABLES) root.style.removeProperty(name);
      root.style.removeProperty('color-scheme');
      delete root.dataset.theme;
    } else {
      for (const [name, value] of Object.entries(tokens(colors))) root.style.setProperty(name, value);
      root.style.colorScheme = luminance(colors.bg) < 0.32 ? 'dark' : 'light';
      root.dataset.theme = preset?.id || 'custom';
    }
    const meta = doc?.querySelector?.('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', colors.bg);
  }

  function setupThemeDialog(doc, win = globalThis) {
    const $ = id => doc.getElementById(id);
    const trigger = $('theme-open'), dialog = $('theme-dialog');
    if (!trigger || !dialog || !$('theme-close')) return;
    const presets = $('theme-presets'), inputs = { bg: $('theme-bg'), accent: $('theme-accent'), text: $('theme-text') };
    const applyButton = $('theme-apply'), resetButton = $('theme-reset'), status = $('theme-status');
    let storage;
    try { storage = win.localStorage; } catch { storage = null; }
    let current = storage ? readColors(storage) : defaultColors();
    apply(doc.documentElement, doc, current);
    let savingUnavailable = false;
    const presetButtons = PRESETS.map(preset => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'theme-preset';
      button.dataset.themePreset = preset.id;
      button.setAttribute('aria-pressed', 'false');
      const swatch = doc.createElement('span');
      swatch.className = 'theme-swatch';
      swatch.style.background = `linear-gradient(135deg, ${preset.bg} 0 59%, ${preset.accent} 59%)`;
      swatch.setAttribute('aria-hidden', 'true');
      const name = doc.createElement('span');
      name.textContent = preset.name;
      button.append(swatch, name);
      button.addEventListener('click', () => { applyChoice({ ...preset }); });
      presets.append(button);
      return button;
    });

    function draft() {
      return colorsFrom({ bg: inputs.bg.value.toLowerCase(), accent: inputs.accent.value.toLowerCase(), text: inputs.text.value.toLowerCase() });
    }
    function persist(colors) {
      savingUnavailable = false;
      if (!storage) { savingUnavailable = true; return; }
      try {
        const preset = findPreset(colors);
        if (preset?.id === DEFAULT_ID) storage.removeItem(STORE_KEY);
        else storage.setItem(STORE_KEY, JSON.stringify(colors));
      } catch { savingUnavailable = true; }
    }
    function syncControls(colors) {
      inputs.bg.value = colors.bg; inputs.accent.value = colors.accent; inputs.text.value = colors.text;
      for (const button of presetButtons) button.setAttribute('aria-pressed', String(findPreset(colors)?.id === button.dataset.themePreset));
    }
    function renderDraft(message = '') {
      const colors = draft();
      const preset = colors ? findPreset(colors) : null;
      for (const button of presetButtons) button.setAttribute('aria-pressed', String(preset?.id === button.dataset.themePreset && Boolean(preset)));
      if (!colors) {
        applyButton.disabled = true;
        status.textContent = '请选择完整的配色。';
        status.classList.add('is-error');
        return;
      }
      const value = tokens(colors);
      const textRatio = contrast(colors.text, colors.bg), accentRatio = contrast(colors.accent, value['--surface']);
      const list = [value['--bg'], value['--surface-deep'], value['--surface'], value['--surface-raised'], value['--accent-surface']];
      const lowest = (names, backgrounds = list) => Math.min(...names.flatMap(name => backgrounds.map(background => contrast(value[name], background))));
      const checks = [
        ['文字与背景', textRatio], ['主色与卡片', accentRatio],
        ['主色与强调底色', contrast(colors.accent, value['--accent-surface'])],
        ['按钮文字', Math.min(contrast(colors.accent, value['--accent-ink']), contrast(value['--accent-bright'], value['--accent-ink']))],
        ['次要与辅助文字', Math.min(lowest(['--muted']), lowest(['--quiet'], list.slice(0, 4)))],
        ['状态色与卡片', Math.min(lowest(['--positive']), lowest(['--negative']))],
      ];
      const failing = checks.filter(([, ratio]) => ratio < 4.5);
      const valid = readable(colors);
      const unchanged = ['bg', 'accent', 'text'].every(key => colors[key] === current[key]);
      applyButton.disabled = !valid || unchanged;
      status.classList.toggle('is-error', !valid);
      status.textContent = message || (failing.length
        ? `${failing.map(([name, ratio]) => `${name} ${ratio.toFixed(1)}:1`).join('、')}，均需至少 4.5:1。请调整后再应用。`
        : unchanged ? `当前配色：${preset?.name || '自定义'}。文字对比度 ${textRatio.toFixed(1)}:1，主色对比度 ${accentRatio.toFixed(1)}:1。`
          : `文字对比度 ${textRatio.toFixed(1)}:1，主色对比度 ${accentRatio.toFixed(1)}:1。点击「应用配色」保存。`);
    }
    function applyChoice(colors, message = '') {
      current = colors;
      apply(doc.documentElement, doc, current);
      persist(current);
      syncControls(current);
      renderDraft(message || (savingUnavailable
        ? '已应用配色，但浏览器禁止本地保存；重新打开后可能恢复默认。'
        : `已应用「${findPreset(current)?.name || '自定义'}」配色，仅保存在当前浏览器。`));
    }
    for (const input of Object.values(inputs)) input.addEventListener('input', () => renderDraft());
    applyButton.addEventListener('click', () => { const colors = draft(); if (colors && readable(colors)) applyChoice(colors); });
    resetButton.addEventListener('click', () => applyChoice(defaultColors(), '已恢复默认配色。'));
    trigger.addEventListener('click', () => {
      if (dialog.open) return;
      syncControls(current);
      dialog.showModal();
      trigger.setAttribute('aria-expanded', 'true');
      $('theme-close').focus({ preventScroll: true });
      renderDraft();
    });
    $('theme-close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('cancel', event => { event.preventDefault(); dialog.close(); });
    dialog.addEventListener('close', () => {
      if (dialog.open) return;
      trigger.setAttribute('aria-expanded', 'false');
      trigger.focus({ preventScroll: true });
    });
    win.addEventListener?.('storage', event => {
      if (event.key !== STORE_KEY) return;
      current = readColors(event.storageArea || storage || { getItem: () => null });
      apply(doc.documentElement, doc, current);
      if (dialog.open) { syncControls(current); renderDraft(); }
    });
  }

  const api = { STORE_KEY, PRESETS, DEFAULT_ID, tokens, contrast, colorsFrom, readable, readColors, apply, setupThemeDialog };
  globalThis.DotaTheme = api;
  if (typeof document !== 'undefined' && document.documentElement) {
    let storage = null;
    try { storage = globalThis.localStorage; } catch { /* Storage may be blocked for local files. */ }
    apply(document.documentElement, document, readColors(storage || { getItem: () => null }));
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setupThemeDialog(document, globalThis), { once: true });
    else setupThemeDialog(document, globalThis);
  }
})();
