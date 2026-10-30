#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ENGINE_VERSION, ENGINE_DIR } = require('../server/config');

const BASE = path.join(__dirname, '..');
const args = process.argv.slice(2);
const DOWNLOAD = args.includes('--download');
const VERSION_URL = 'https://clientsettingscdn.roblox.com/v2/client-version/WebClientApp';
const CORE_FILES = ['/WasmPlayer.js', '/WebClient.js', '/WebClient.wasm', '/WebClient.metadata.json', '/audio-processor-fast.js', '/shaders/shaders_glsles3_web.pack'];
const VERSION_FILES = [
  'server/config.js',
  'tools/prep.js',
  'tools/bench.js',
  'tools/patch-engine.js',
  'public/index.html',
];
const CONCURRENCY = 16;

const bundleDir = version => path.join(path.dirname(ENGINE_DIR), `${version}-RobloxWebClient`);
const bundleUrl = version => `https://setup.rbxcdn.com/webclient/${version}-RobloxWebClient`;

async function latest() {
  const res = await fetch(VERSION_URL);
  if (!res.ok) throw new Error(`${VERSION_URL} answered ${res.status}`);
  return res.json();
}

async function download(version, list, dir) {
  let done = 0, bytes = 0;
  const failed = [];
  const queue = [...list];
  const worker = async () => {
    while (queue.length) {
      const file = queue.shift();
      const url = bundleUrl(version) + file.split('/').map(encodeURIComponent).join('/');
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(String(res.status));
        const data = Buffer.from(await res.arrayBuffer());
        const dest = path.join(dir, ...file.replace(/^\//, '').split('/'));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, data);
        bytes += data.length;
      } catch (err) {
        failed.push(`${file} (${err.message})`);
      }
      done++;
      if (done % 250 === 0) console.log(`  ${done}/${list.length} files`);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { done, bytes, failed };
}

function filesNaming(version) {
  const hits = [];
  for (const rel of VERSION_FILES) {
    try {
      if (fs.readFileSync(path.join(BASE, rel), 'utf8').includes(version)) hits.push(rel);
    } catch {}
  }
  const chunks = path.join(BASE, 'public', 'play.roblox.com');
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js') && fs.readFileSync(full, 'utf8').includes(version)) hits.push(path.relative(BASE, full));
    }
  };
  try { walk(chunks); } catch {}
  return hits;
}

async function main() {
  const info = await latest();
  const current = ENGINE_VERSION;
  console.log(`WebBlox engine: ${current}`);
  console.log(`Roblox web client: ${info.clientVersionUpload} (${info.version})`);
  if (info.clientVersionUpload === current) {
    console.log('\nUp to date.');
    return 0;
  }
  console.log('\nA new web client build is available.');
  if (!DOWNLOAD) {
    console.log('Run `npm run update-engine -- --download` to fetch it and check the patches against it.');
    return 2;
  }

  const target = bundleDir(info.clientVersionUpload);
  if (!fs.existsSync(target)) {
    console.log(`\nCopying ${path.relative(BASE, ENGINE_DIR)} to keep files the CDN no longer lists`);
    fs.cpSync(ENGINE_DIR, target, { recursive: true });
  }
  console.log('Downloading the new metadata');
  const meta = await download(info.clientVersionUpload, ['/WebClient.metadata.json'], target);
  if (meta.failed.length) throw new Error(`could not download WebClient.metadata.json: ${meta.failed[0]}`);
  const listed = JSON.parse(fs.readFileSync(path.join(target, 'WebClient.metadata.json'), 'utf8')).map(e => e.path);
  const list = [...new Set([...listed, ...CORE_FILES])].sort();
  console.log(`Downloading ${list.length} files`);
  const result = await download(info.clientVersionUpload, list, target);
  console.log(`  ${result.done - result.failed.length}/${list.length} files, ${(result.bytes / 1e6).toFixed(1)} MB`);
  for (const f of result.failed.slice(0, 20)) console.log(`  failed: ${f}`);

  console.log('\nChecking the WebBlox patches against the new bundle');
  let report = '';
  try {
    report = execFileSync(process.execPath, [path.join(__dirname, 'patch-engine.js'), '--check', '--bundle', target], { encoding: 'utf8' });
  } catch (err) {
    report = String(err.stdout || err.message);
  }
  console.log(report.trimEnd());

  console.log('\nNext steps:');
  console.log(`  1. Re-derive every patch reported FAILED above (see "Updating the engine" in the README).`);
  console.log(`  2. Change ${current} to ${info.clientVersionUpload} in:`);
  for (const rel of filesNaming(current)) console.log(`       ${rel}`);
  console.log(`  3. Run \`npm run prep\`, \`npm run patch -- --bundle ${path.relative(BASE, target)}\`, then \`npm run smoke\`.`);
  console.log(`  4. Delete ${path.relative(BASE, ENGINE_DIR)} once the new build works.`);
  return 2;
}

main().then(code => { process.exitCode = code; }).catch(err => {
  console.error(`update check failed: ${err.message}`);
  process.exitCode = 1;
});
