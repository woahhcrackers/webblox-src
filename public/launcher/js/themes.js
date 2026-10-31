import { el } from './core.js';
import { loaderPreview, loadPreviewIcons, previewKey, themePreview } from './previews.js';

const LOADER_KEY = 'webblox.launcher.loader';
const DEFAULT_LOADER = 'tilt';
const LOADERS = [
  ['tilt', 'Tilt'],
  ['classic', 'Classic'],
  ['2014', '2014'],
  ['2016', '2016'],
  ['2020', '2017–2022'],
];
const VARIANTS = {
  tilt: [
    ['standard', 'Standard'],
    ['pioneer', 'Pioneer'],
  ],
  classic: [
    ['web', 'Web'],
    ['client-2023', 'Client (2023 onward)'],
    ['client-2022', 'Client launch (2022)'],
  ],
  2016: [
    ['standard', 'Standard'],
    ['console', 'Console'],
  ],
  2020: [
    ['thumbnail', 'Thumbnail (2017–2021)'],
    ['icon', 'Square icon (2021–2022)'],
    ['white', 'White (2017)'],
  ],
};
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
  ['xbox', 'Xbox'],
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

let shownPreviews = '';

export function refreshThemePreviews() {
  const group = document.querySelector('.theme-grid');
  if (!group || previewKey() === shownPreviews) return;
  shownPreviews = previewKey();
  group.querySelectorAll('.theme-card').forEach(card => {
    card.querySelector('.theme-preview').replaceWith(themePreview(resolve(card.querySelector('input').value)));
  });
  loadPreviewIcons(group);
  paintLoaderPreviews();
}

function paintLoaderPreviews() {
  const loaders = document.querySelector('.loader-grid');
  if (!loaders) return;
  loaders.querySelectorAll('.theme-card').forEach(card => {
    const loader = card.querySelector('input').value;
    card.querySelector('.theme-preview').replaceWith(loaderPreview(loader, savedVariant(loader)));
  });
  loadPreviewIcons(loaders);
  document.querySelectorAll('.loader-variants').forEach(panel => {
    panel.querySelectorAll('.theme-card').forEach(card => {
      card.querySelector('.theme-preview').replaceWith(loaderPreview(panel.dataset.loader, card.querySelector('input').value));
    });
    loadPreviewIcons(panel);
  });
}

function savedVariant(loader) {
  const options = VARIANTS[loader];
  if (!options) return '';
  try {
    const value = localStorage.getItem(LOADER_KEY + loader);
    return options.some(([id]) => id === value) ? value : options[0][0];
  } catch {
    return options[0][0];
  }
}

function savedLoader() {
  try {
    const value = localStorage.getItem(LOADER_KEY);
    return LOADERS.some(([id]) => id === value) ? value : DEFAULT_LOADER;
  } catch {
    return DEFAULT_LOADER;
  }
}

function variantPicker(loader, loaderName) {
  const panel = el('div', 'loader-variants');
  panel.dataset.loader = loader;
  const title = `${loaderName} variant`;
  const heading = el('h3', 'loader-variants-title', title);
  const group = el('div', 'loader-variant-grid');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', title);
  const current = savedVariant(loader);
  for (const [id, name] of VARIANTS[loader]) {
    const card = el('label', 'theme-card');
    const input = el('input');
    input.type = 'radio';
    input.name = `launcher-loader-variant-${loader}`;
    input.value = id;
    input.checked = id === current;
    input.addEventListener('change', () => {
      try {
        localStorage.setItem(LOADER_KEY + loader, id);
      } catch {}
      paintLoaderPreviews();
    });
    card.append(input, loaderPreview(loader, id), el('span', 'theme-name', name));
    group.append(card);
  }
  panel.append(heading, group);
  loadPreviewIcons(group);
  return panel;
}

export function loaderPicker() {
  const wrapper = el('div');
  const group = el('div', 'loader-grid');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', 'Loading screen');
  const current = savedLoader();
  const panels = LOADERS.filter(([id]) => VARIANTS[id]).map(([id, name]) => {
    const panel = variantPicker(id, name);
    panel.hidden = id !== current;
    return panel;
  });
  for (const [id, name] of LOADERS) {
    const card = el('label', 'theme-card');
    const input = el('input');
    input.type = 'radio';
    input.name = 'launcher-loader';
    input.value = id;
    input.checked = id === current;
    input.addEventListener('change', () => {
      try {
        localStorage.setItem(LOADER_KEY, id);
      } catch {}
      panels.forEach(panel => {
        panel.hidden = panel.dataset.loader !== id;
      });
    });
    card.append(input, loaderPreview(id, savedVariant(id)), el('span', 'theme-name', name));
    group.append(card);
  }
  loadPreviewIcons(group);
  wrapper.append(group, ...panels);
  return wrapper;
}

const UI_ERA_KEY = 'webblox.launcher.uiEra';
const CURRENT_UI = { id: '', label: 'Current' };

function savedUiEra() {
  try {
    return localStorage.getItem(UI_ERA_KEY) || '';
  } catch {
    return '';
  }
}

async function requestUiEras() {
  const response = await fetch('/__uieras');
  if (!response.ok) throw new Error(`in-game UI list returned ${response.status}`);
  return response.json();
}

export function uiEraPicker() {
  const wrapper = el('div');
  const note = el('p', 'ui-era-note', 'Runs the real Roblox in-game UI from that time. Applies the next time you join a game.');
  const group = el('div', 'loader-grid');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', 'In-game UI');
  wrapper.append(note, group);
  requestUiEras().then(list => {
    const saved = savedUiEra();
    const current = list.some(era => era.id === saved) ? saved : CURRENT_UI.id;
    for (const era of [CURRENT_UI, ...list]) {
      const card = el('label', 'theme-card');
      const input = el('input');
      input.type = 'radio';
      input.name = 'launcher-ui-era';
      input.value = era.id;
      input.checked = era.id === current;
      input.addEventListener('change', () => {
        try {
          if (era.id) localStorage.setItem(UI_ERA_KEY, era.id);
          else localStorage.removeItem(UI_ERA_KEY);
        } catch {}
      });
      const preview = el('span', 'theme-preview ui-era-preview');
      const image = el('img');
      image.src = `/launcher/ui-eras/${era.id || 'current'}.jpg`;
      image.alt = '';
      image.loading = 'lazy';
      preview.append(image);
      card.append(input, preview, el('span', 'theme-name', era.label));
      group.append(card);
    }
  }, () => {
    wrapper.closest('section')?.remove();
    wrapper.remove();
  });
  return wrapper;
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
    card.append(input, themePreview(resolve(id)), el('span', 'theme-name', name));
    group.append(card);
  }
  shownPreviews = previewKey();
  loadPreviewIcons(group);
  return group;
}
