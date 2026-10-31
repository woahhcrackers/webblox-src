import { el } from './core.js';

const THEME_KEY = 'webblox.launcher.theme';
const DEFAULT_THEME = 'dark';
const THEMES = [
  ['system', 'Match system'],
  ['dark', 'Dark'],
  ['light', 'Light'],
  ['midnight', 'Midnight'],
  ['ocean', 'Ocean'],
  ['grape', 'Grape'],
  ['emerald', 'Emerald'],
  ['rose', 'Rose'],
];
const systemLight = matchMedia('(prefers-color-scheme: light)');
const resolve = theme => (theme === 'system' ? (systemLight.matches ? 'light' : 'dark') : theme);

function savedTheme() {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return THEMES.some(([id]) => id === value) ? value : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

function applyTheme() {
  document.documentElement.dataset.theme = resolve(savedTheme());
}

export function watchTheme() {
  applyTheme();
  systemLight.addEventListener('change', applyTheme);
  window.addEventListener('storage', event => {
    if (event.key === THEME_KEY) applyTheme();
  });
}

function preview(theme) {
  const box = el('span', 'theme-preview');
  box.dataset.theme = resolve(theme);
  const top = el('span', 'theme-top');
  top.append(el('span', 'theme-logo'), el('span', 'theme-search'));
  const tiles = el('span', 'theme-tiles');
  tiles.append(el('span', 'theme-tile'), el('span', 'theme-tile'), el('span', 'theme-play'));
  box.append(top, tiles);
  return box;
}

export function themePicker() {
  const group = el('div', 'theme-grid');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', 'Theme');
  const current = savedTheme();
  for (const [id, name] of THEMES) {
    const card = el('label', 'theme-card');
    const input = el('input');
    input.type = 'radio';
    input.name = 'launcher-theme';
    input.value = id;
    input.checked = id === current;
    input.addEventListener('change', () => {
      try {
        localStorage.setItem(THEME_KEY, id);
      } catch {}
      applyTheme();
    });
    card.append(input, preview(id), el('span', 'theme-name', name));
    group.append(card);
  }
  return group;
}
