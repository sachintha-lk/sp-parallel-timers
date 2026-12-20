#!/usr/bin/env node
// Packs only the required plugin runtime files into dist/sp-parallel-timers-<version>.zip and prints its SHA-256.
//
//   node scripts/pack.mjs    (or: npm run pack)

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

const ROOT = join(import.meta.dirname, '..');
const PLUGIN_DIR = join(ROOT, 'plugin');
const DIST_DIR = join(ROOT, 'dist');
const MAX_ZIP_BYTES = 10 * 1024 * 1024;
const SOURCES = {
  'icon.svg': join(PLUGIN_DIR, 'icon.svg'),
  'manifest.json': join(PLUGIN_DIR, 'manifest.json'),
  'index.html': join(DIST_DIR, 'index.html'),
  'plugin.js': join(DIST_DIR, 'plugin.js'),
};

const fail = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};

const readManifest = () => {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(SOURCES['manifest.json'], 'utf8'));
  } catch (e) {
    fail(`plugin/manifest.json is missing or not valid JSON: ${e.message}`);
  }
  for (const key of ['id', 'name', 'version', 'manifestVersion', 'minSupVersion']) {
    if (!manifest[key]) fail(`plugin/manifest.json needs "${key}"`);
  }
  if (manifest.id.includes(':')) fail('plugin/manifest.json "id" must not contain ":"');
  if (!/^\d+(\.\d+)*$/.test(manifest.version)) {
    fail(`plugin/manifest.json "version" must be numeric like 1.2.0, got "${manifest.version}"`);
  }
  return manifest;
};

const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const zip = (entries) => {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const [name, fullPath] of entries) {
    const data = readFileSync(fullPath);
    const packed = deflateRawSync(data, { level: 9 });
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, packed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + packed.length;
  }

  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, ...centrals, end]);
};

const manifest = readManifest();
const entries = Object.entries(SOURCES)
  .filter(([, fullPath]) => existsSync(fullPath))
  .sort(([a], [b]) => a.localeCompare(b));
const names = entries.map(([name]) => name);

if (manifest.iFrame && !names.includes('index.html')) {
  fail('manifest.json sets "iFrame": true, but dist/index.html is missing — run "npm run build" first');
}
if (manifest.icon && !names.includes(manifest.icon)) {
  fail(`manifest.json references icon "${manifest.icon}", but plugin/${manifest.icon} is missing`);
}
if (!names.includes('plugin.js') && !names.includes('index.html')) {
  fail('need dist/plugin.js and/or dist/index.html');
}

const outName = `sp-parallel-timers-${manifest.version}.zip`;
const outPath = join('dist', outName);
const archive = zip(entries);
if (archive.length > MAX_ZIP_BYTES) {
  fail(`${outPath} is ${archive.length} bytes; Super Productivity refuses plugins over 10 MB`);
}

mkdirSync(DIST_DIR, { recursive: true });
writeFileSync(join(ROOT, outPath), archive);
const sha256 = createHash('sha256').update(archive).digest('hex');

console.log(`✓ ${outPath}: ${manifest.name} ${manifest.version} (${entries.length} files)`);
for (const name of names) console.log(`  ${name}`);
console.log(`sha256: ${sha256}`);
