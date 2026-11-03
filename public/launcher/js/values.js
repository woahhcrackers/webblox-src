import { api, el } from './core.js';

const OPTIONS_KEY = 'webblox.launcher.rovalk';
const DATA_KEY = 'webblox.launcher.rolimons';
const DATA_MS = 5 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const ITEMS_URL = 'https://api.rolimons.com/items/v3/itemdetails';
const DEMAND = ['Terrible', 'Low', 'Normal', 'High', 'Amazing'];
const TREND = ['Lowering', 'Unstable', 'Stable', 'Raising', 'Fluctuating'];

export const ROVALK_FEATURES = [
  ['Values', [
    ['tradeValues', 'Values in trades', 'Rolimons values on items and offer totals, next to RAP.'],
    ['listValues', 'Values on trade lists', 'What each side of a trade is worth, shown in the trade list.'],
    ['itemPages', 'Values on item pages', 'Value, demand and trend on Marketplace pages for limiteds.'],
    ['profiles', 'Values on profiles', "The total value and RAP of a person's limiteds."],
  ]],
  ['Trading', [
    ['winLoss', 'Win/loss stats', 'How much value and RAP you gain or lose on a trade.'],
    ['postTax', 'Post-tax trade value', "What a trade is worth to you after Roblox's 30% Robux fee."],
    ['notifications', 'Inbound trade notifications', 'A notice when a new trade comes in while the launcher is open.', false],
  ]],
  ['Items', [
    ['flags', 'Flag rare and projected items', 'Marks items Rolimons lists as rare, or whose RAP is projected.'],
    ['links', 'Rolimons links', 'Links items and people to their Rolimons pages.'],
  ]],
];
const DEFAULTS = Object.fromEntries([['enabled', false], ...ROVALK_FEATURES.flatMap(([, list]) => list.map(([key, , , on = true]) => [key, on]))]);

function readOptions() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(OPTIONS_KEY)) };
  } catch {
    return { ...DEFAULTS };
  }
}

let options = readOptions();
let data = null;
let pending = null;
let failedAt = 0;

try {
  const saved = JSON.parse(localStorage.getItem(DATA_KEY));
  if (saved?.assets) data = saved;
} catch {}

export const rovalkOn = key => Boolean(options.enabled && (key === undefined || options[key]));

export function setRovalk(key, on) {
  options = { ...options, [key]: on };
  try {
    localStorage.setItem(OPTIONS_KEY, JSON.stringify(options));
  } catch {}
  if (options.enabled) loadValues();
}

export async function loadValues() {
  if (!options.enabled) return null;
  if (data && Date.now() - data.at < DATA_MS) return data;
  if (Date.now() - failedAt < RETRY_MS) return data;
  pending ||= api(ITEMS_URL)
    .then(result => {
      if (!result?.assets) throw new Error('Rolimons sent no item list');
      data = { at: Date.now(), assets: result.assets, bundles: result.bundles || {} };
      try {
        localStorage.setItem(DATA_KEY, JSON.stringify(data));
      } catch {}
      return data;
    })
    .catch(err => {
      failedAt = Date.now();
      console.warn('[launcher] Rolimons values failed:', err.message);
      return data;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

export function itemValues(itemType, id) {
  const entry = (itemType === 'Bundle' ? data?.bundles : data?.assets)?.[id];
  if (!entry) return null;
  const [name, acronym, rap, value, worth, demand, trend, projected, rare] = entry;
  return { name, acronym, rap, value: value > 0 ? value : null, worth: worth > 0 ? worth : rap, demand: DEMAND[demand] || null, trend: TREND[trend] || null, projected: projected === 1, rare: rare === 1 };
}

export const worthOf = item => itemValues(item.itemType, item.targetId)?.worth ?? item.rap;

export function itemFlags(itemType, id) {
  if (!rovalkOn('flags')) return null;
  const info = itemValues(itemType, id);
  if (!info?.rare && !info?.projected) return null;
  const box = el('span', 'item-flags');
  if (info.rare) {
    const flag = el('span', 'item-flag rare', 'Rare');
    flag.title = 'Rolimons lists this item as rare.';
    box.append(flag);
  }
  if (info.projected) {
    const flag = el('span', 'item-flag projected', 'Projected');
    flag.title = 'Projected: its RAP has been pushed above what it normally sells for.';
    box.append(flag);
  }
  return box;
}

export const rolimonsItem = id => `https://www.rolimons.com/item/${id}`;
export const rolimonsPlayer = id => `https://www.rolimons.com/player/${id}`;

export function rovalkSettings() {
  const list = el('div', 'settings-list');
  const subs = [];
  const toggle = (key, title, text) => {
    const row = el('label', 'setting switch-setting');
    const words = el('span', 'setting-text');
    words.append(el('strong', '', title), el('span', '', text));
    const input = el('input', 'switch');
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    input.checked = options[key];
    input.addEventListener('change', () => {
      setRovalk(key, input.checked);
      paint();
    });
    row.append(words, input);
    return { row, input };
  };
  const master = toggle('enabled', 'Turn on RoValk', 'Trading tools from the RoValk extension, built into WebBlox. Values, demand and flags come from Rolimons.');
  list.append(master.row);
  for (const [group, features] of ROVALK_FEATURES) {
    list.append(el('h3', 'settings-subhead', group));
    for (const [key, title, text] of features) {
      const sub = toggle(key, title, text);
      subs.push(sub);
      list.append(sub.row);
    }
  }
  function paint() {
    for (const sub of subs) {
      sub.input.disabled = !options.enabled;
      sub.row.classList.toggle('off', !options.enabled);
    }
  }
  paint();
  return list;
}
