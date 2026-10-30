const fs = require('fs');
const path = require('path');
const { BASE } = require('./config');
const files = require('./asset-files');

const DIR = path.join(BASE, '.cache', 'places');
const INDEX_FILE = path.join(DIR, 'index.json');
const NAME_URL = id => `https://economy.roblox.com/v2/assets/${id}/details`;

const ASSET_TYPES = {
  1: 'Image', 2: 'TShirt', 3: 'Audio', 4: 'Mesh', 5: 'Lua', 8: 'Hat', 9: 'Place', 10: 'Model', 11: 'Shirt', 12: 'Pants',
  13: 'Decal', 17: 'Head', 18: 'Face', 19: 'Gear', 24: 'Animation', 27: 'Torso', 28: 'RightArm', 29: 'LeftArm',
  30: 'LeftLeg', 31: 'RightLeg', 32: 'Package', 38: 'Plugin', 39: 'SolidModel', 40: 'MeshPart', 41: 'HairAccessory',
  42: 'FaceAccessory', 43: 'NeckAccessory', 44: 'ShoulderAccessory', 45: 'FrontAccessory', 46: 'BackAccessory',
  47: 'WaistAccessory', 48: 'ClimbAnimation', 49: 'DeathAnimation', 50: 'FallAnimation', 51: 'IdleAnimation',
  52: 'JumpAnimation', 53: 'RunAnimation', 54: 'SwimAnimation', 55: 'WalkAnimation', 56: 'PoseAnimation',
  59: 'LocalizationTableManifest', 61: 'EmoteAnimation', 62: 'Video', 63: 'TexturePack', 64: 'TShirtAccessory',
  65: 'ShirtAccessory', 66: 'PantsAccessory', 67: 'JacketAccessory', 68: 'SweaterAccessory', 69: 'ShortsAccessory',
  70: 'LeftShoeAccessory', 71: 'RightShoeAccessory', 72: 'DressSkirtAccessory', 73: 'FontFamily', 76: 'EyebrowAccessory',
  77: 'EyelashAccessory', 78: 'MoodAnimation', 79: 'DynamicHead', 88: 'FaceMakeup', 89: 'LipMakeup', 90: 'EyeMakeup',
};

const places = new Map();
const clients = new Map();
const lookups = new Map();
const ALWAYS_SAVED_TYPES = new Set(['FontFamily', 'FontFile', 'LocalizationTableTranslation']);
const assetIdOf = text => (/[?&]id=(\d+)/i.exec(text || '') || /rbxassetid:\/\/(\d+)/i.exec(text || '') || /^(\d{4,})$/.exec(text || '') || [])[1] || null;
let indexTimer = null;

const placeFile = id => path.join(DIR, `${id}.jsonl`);

function place(id) {
  let p = places.get(id);
  if (!p) {
    p = { id, name: null, universeId: null, joins: 0, firstJoin: null, lastJoin: null, assets: new Map(), pending: [], writing: false, gameIds: null, sceneLines: null, hrefs: new Map() };
    places.set(id, p);
  }
  return p;
}

function merge(p, line) {
  const old = p.assets.get(line.k);
  if (old) {
    for (const field of ['id', 'type', 'format', 'bytes', 'file']) if (line[field] != null) old[field] = line[field];
    return;
  }
  p.assets.set(line.k, { key: line.k, id: line.id ?? null, type: line.type ?? null, format: line.format ?? null, bytes: line.bytes ?? null, file: line.file ?? null, firstSeen: line.t });
}

function load() {
  let index = {};
  try { index = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')); } catch {}
  for (const [id, meta] of Object.entries(index)) Object.assign(place(id), meta, { id });
  let records = [];
  try { records = fs.readdirSync(DIR).filter(name => name.endsWith('.jsonl')); } catch {}
  for (const name of records) {
    const p = place(name.slice(0, -6));
    for (const text of fs.readFileSync(path.join(DIR, name), 'utf8').split('\n')) {
      if (!text) continue;
      try { merge(p, JSON.parse(text)); } catch {}
    }
    for (const asset of p.assets.values()) {
      files.known(asset);
      remember(asset.key, asset);
    }
  }
}

function saveIndex() {
  clearTimeout(indexTimer);
  indexTimer = setTimeout(() => {
    const out = {};
    for (const p of places.values()) {
      if (p.joins) out[p.id] = { name: p.name, universeId: p.universeId, dir: p.dir || null, joins: p.joins, firstJoin: p.firstJoin, lastJoin: p.lastJoin };
    }
    fs.promises.mkdir(DIR, { recursive: true })
      .then(() => fs.promises.writeFile(INDEX_FILE, JSON.stringify(out, null, 1)))
      .catch(() => {});
  }, 1000);
  indexTimer.unref();
}

function flush(p) {
  if (p.writing || !p.pending.length) return;
  p.writing = true;
  const lines = p.pending.splice(0).map(line => JSON.stringify(line)).join('\n') + '\n';
  fs.promises.mkdir(DIR, { recursive: true })
    .then(() => fs.promises.appendFile(placeFile(p.id), lines))
    .catch(() => {})
    .finally(() => {
      p.writing = false;
      flush(p);
    });
}

function record(p, key, fields) {
  const old = p.assets.get(key);
  const changed = {};
  let any = !old;
  for (const [field, value] of Object.entries(fields)) {
    if (value == null || (old && old[field] === value)) continue;
    changed[field] = value;
    any = true;
  }
  if (!any) return;
  const line = { k: key, t: Date.now(), ...changed };
  merge(p, line);
  p.pending.push(line);
  flush(p);
}

async function lookupName(p) {
  try {
    const res = await fetch(NAME_URL(p.id));
    if (!res.ok) return;
    const json = await res.json();
    if (json && typeof json.Name === 'string') {
      p.name = json.Name;
      saveIndex();
    }
  } catch {}
}

function noteJoin(client, joinScript) {
  const id = joinScript && joinScript.PlaceId != null ? String(joinScript.PlaceId) : null;
  if (!id) return;
  const p = place(id);
  const now = Date.now();
  p.joins++;
  p.firstJoin ??= now;
  p.lastJoin = now;
  if (joinScript.UniverseId != null) p.universeId = String(joinScript.UniverseId);
  clients.set(client || '', id);
  saveIndex();
  if (!p.name) p.nameLookup = lookupName(p);
}

const leavePlace = client => clients.delete(client || '');

const currentPlace = client => {
  const id = clients.get(client || '');
  return id ? place(id) : null;
};

const assetKey = url => url.hostname + url.pathname;

function remember(key, meta) {
  if ((meta.id || meta.type) && !lookups.has(key)) lookups.set(key, { id: meta.id, type: meta.type, format: meta.format });
}

function noteBatch(client, asked, answered) {
  const p = currentPlace(client);
  if (!Array.isArray(asked) || !Array.isArray(answered)) return;
  const byRequestId = new Map(asked.map(item => [String(item && item.requestId), item]));
  for (const item of answered) {
    if (!item) continue;
    const locations = Array.isArray(item.locations) ? [...item.locations] : [];
    if (typeof item.location === 'string') locations.push({ location: item.location });
    const ask = byRequestId.get(String(item.requestId)) || {};
    const id = ask.assetId ?? ask.assetVersionId ?? null;
    const type = ASSET_TYPES[item.assetTypeId] || ask.assetType || (item.assetTypeId != null ? String(item.assetTypeId) : null);
    for (const location of locations) {
      if (!location || typeof location.location !== 'string') continue;
      let url;
      try { url = new URL(location.location); } catch { continue; }
      const key = assetKey(url);
      const meta = { id: id == null ? null : String(id), type, format: location.assetFormat || null };
      remember(key, meta);
      if (!p) continue;
      const known = p.assets.get(key);
      if (!known || (!known.id && !known.type)) record(p, key, meta);
      const asset = p.assets.get(key);
      if (asset.file) files.relocate(p, asset);
      else {
        p.hrefs.set(key, location.location);
        if (isGameAsset(p, asset)) files.saveLater(p, asset, location.location);
      }
    }
  }
}

function noteAsset(client, url, response) {
  const p = currentPlace(client);
  if (!p) return;
  const key = assetKey(url);
  const known = p.assets.get(key);
  const meta = !known || (!known.id && !known.type) ? lookups.get(key) : null;
  record(p, key, { ...meta, bytes: response && response.body ? response.body.length : null });
  const asset = p.assets.get(key);
  if (isGameAsset(p, asset)) files.saveResponse(p, asset, response);
}

function sceneGameIds(item) {
  const texts = item.k === 'mesh' || item.k === 'rp'
    ? [item.m, item.t, item.sa && item.sa.c, item.sa && item.sa.n, item.sa && item.sa.m, item.sa && item.sa.r, item.sa && item.sa.p]
    : item.k === 'image' || item.k === 'sound' || item.k === 'animation' || item.k === 'play' ? [item.id] : [];
  return texts.map(assetIdOf).filter(Boolean);
}

function loadScene(p) {
  if (p.gameIds) return;
  p.gameIds = new Set();
  p.sceneLines = new Set();
  let text = '';
  try { text = fs.readFileSync(path.join(DIR, `${p.id}.scene.jsonl`), 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    p.sceneLines.add(line);
    try { for (const id of sceneGameIds(JSON.parse(line))) p.gameIds.add(id); } catch {}
  }
}

function isGameAsset(p, asset) {
  if (!asset) return false;
  if (ALWAYS_SAVED_TYPES.has(asset.type)) return true;
  loadScene(p);
  return Boolean(asset.id && p.gameIds.has(asset.id));
}

function noteScene(placeId, items) {
  const id = String(placeId || '');
  if (!/^\d+$/.test(id)) return;
  const p = place(id);
  loadScene(p);
  const fresh = [];
  const confirmed = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const text = JSON.stringify(item);
    if (p.sceneLines.has(text)) continue;
    p.sceneLines.add(text);
    fresh.push(text);
    for (const assetId of sceneGameIds(item)) {
      if (!p.gameIds.has(assetId)) confirmed.add(assetId);
      p.gameIds.add(assetId);
    }
  }
  if (confirmed.size) {
    for (const asset of p.assets.values()) {
      if (asset.file || !asset.id || !confirmed.has(asset.id)) continue;
      const href = p.hrefs.get(asset.key);
      if (href) files.saveLater(p, asset, href);
    }
  }
  if (!fresh.length) return;
  fs.promises.mkdir(DIR, { recursive: true })
    .then(() => fs.promises.appendFile(path.join(DIR, `${id}.scene.jsonl`), fresh.join('\n') + '\n'))
    .catch(() => {});
}

async function pruneSaved() {
  if (!files.SAVE_ASSETS) return;
  let removed = 0;
  for (const p of places.values()) {
    loadScene(p);
    if (!p.gameIds.size) continue;
    for (const asset of [...p.assets.values()]) {
      if (!asset.file || isGameAsset(p, asset)) continue;
      if (await files.removeFile(asset.file)) removed++;
      record(p, asset.key, { file: '' });
    }
  }
  if (removed) console.log(`[assets] removed ${removed} saved file(s) that are not game assets`);
}

function summary(p, inMemory) {
  let bytes = 0;
  let resident = 0;
  let saved = 0;
  for (const asset of p.assets.values()) {
    bytes += asset.bytes || 0;
    if (asset.file) saved++;
    if (inMemory(asset.key)) resident++;
  }
  return { placeId: p.id, universeId: p.universeId, name: p.name, joins: p.joins, firstJoin: p.firstJoin, lastJoin: p.lastJoin,
           assetCount: p.assets.size, bytes, inMemory: resident, saved, folder: files.folderOf(p) };
}

function search({ place: id, q, type, limit } = {}, inMemory = () => false) {
  const max = Math.max(1, Math.min(Number(limit) || 500, 100000));
  const typeMatch = asset => !type || String(asset.type || '').toLowerCase() === String(type).toLowerCase();
  if (id) {
    const p = places.get(String(id));
    if (!p) return { error: `no cache records for place ${id}` };
    const needle = q ? String(q).toLowerCase() : null;
    const assets = [];
    for (const asset of p.assets.values()) {
      if (!typeMatch(asset)) continue;
      if (needle && !`${asset.id || ''} ${asset.key} ${asset.type || ''}`.toLowerCase().includes(needle)) continue;
      assets.push({ ...asset, path: asset.file ? files.absolute(asset.file) : null, inMemory: inMemory(asset.key) });
    }
    assets.sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
    return { ...summary(p, inMemory), matched: assets.length, assets: assets.slice(0, max) };
  }
  const needle = q ? String(q).toLowerCase() : null;
  const out = [];
  for (const p of places.values()) {
    const meta = `${p.id} ${p.universeId || ''} ${p.name || ''}`.toLowerCase();
    let assetHits = [];
    if (needle) {
      for (const asset of p.assets.values()) {
        if (typeMatch(asset) && (asset.id === needle || asset.key.toLowerCase().includes(needle))) assetHits.push(asset);
      }
      if (!meta.includes(needle) && !assetHits.length) continue;
    }
    const row = summary(p, inMemory);
    if (assetHits.length) row.assetMatches = assetHits.slice(0, 20).map(asset => ({ ...asset, inMemory: inMemory(asset.key) }));
    out.push(row);
  }
  out.sort((a, b) => (b.lastJoin || 0) - (a.lastJoin || 0));
  return { places: out.slice(0, max) };
}

files.init({ record, saveIndex });
load();
files.repair([...places.values()]).then(pruneSaved);

module.exports = { noteJoin, leavePlace, noteBatch, noteAsset, noteScene, search, DIR };
