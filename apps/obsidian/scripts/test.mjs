import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = await mkdtemp(path.join(tmpdir(), 'readacross-tests-'));
try {
  const outfile = path.join(temporary, 'exports.mjs');
  await build({ absWorkingDir: root, entryPoints: ['tests/exports.ts'], outfile, bundle: true, platform: 'node', format: 'esm', target: 'es2022', alias: { obsidian: path.join(root, 'tests/obsidian-stub.ts'), 'tesseract.js': path.join(root, 'tests/tesseract-stub.ts') }, logLevel: 'warning' });
  const result = spawnSync(process.execPath, ['--test', path.join(root, 'tests/core.test.mjs')], { stdio: 'inherit', env: { ...process.env, READACROSS_TEST_MODULE: outfile } });
  process.exitCode = result.status ?? 1;
} finally { await rm(temporary, { recursive: true, force: true }); }
