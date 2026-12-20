#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const ROOT = join(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist');
const PLACEHOLDER = '/* __INLINE_SCRIPT__ */';

const bundle = async (entryPoint) => {
  const result = await build({
    entryPoints: [entryPoint],
    bundle: true,
    format: 'iife',
    target: ['es2022'],
    write: false,
    minify: false,
  });
  return result.outputFiles[0].text;
};

const [hostJs, uiJs] = await Promise.all([
  bundle(join(ROOT, 'src', 'plugin.ts')),
  bundle(join(ROOT, 'src', 'ui.ts')),
]);

mkdirSync(DIST, { recursive: true });
writeFileSync(join(DIST, 'plugin.js'), hostJs, 'utf8');

const safeUiJs = uiJs.replace(/<\/script>/gi, '<\\/script>');
const template = readFileSync(join(ROOT, 'src', 'template.html'), 'utf8');

if (!template.includes(PLACEHOLDER)) {
  throw new Error(`src/template.html is missing ${PLACEHOLDER}`);
}

const html = template.replace(PLACEHOLDER, () => safeUiJs);
writeFileSync(join(DIST, 'index.html'), html, 'utf8');
console.log('✓ Built dist/plugin.js and dist/index.html');
