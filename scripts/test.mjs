#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';

const ROOT = join(import.meta.dirname, '..');
const TESTS_DIR = join(ROOT, 'tests');
const outDir = mkdtempSync(join(tmpdir(), 'sp-parallel-timers-tests-'));

try {
  const entries = readdirSync(TESTS_DIR)
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => join(TESTS_DIR, name));

  await build({
    entryPoints: entries,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: ['node20'],
    outdir: outDir,
    outExtension: { '.js': '.mjs' },
  });

  const builtFiles = readdirSync(outDir)
    .filter((name) => name.endsWith('.mjs'))
    .map((name) => join(outDir, name));

  const result = spawnSync(process.execPath, ['--test', ...builtFiles], {
    stdio: 'inherit',
  });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
