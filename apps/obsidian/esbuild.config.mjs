import { build, context } from 'esbuild';
import { builtinModules, createRequire } from 'node:module';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const out = path.join(root, 'dist');
await rm(path.join(out, 'ocr/core'), { recursive: true, force: true });
await rm(path.join(out, 'licenses'), { recursive: true, force: true });
await mkdir(path.join(out, 'ocr/core'), { recursive: true });
for (const name of ['manifest.json', 'versions.json', 'styles.css']) await cp(path.join(root, name), path.join(out, name));
const tess = path.dirname(require.resolve('tesseract.js/package.json'));
const core = path.dirname(require.resolve('tesseract.js-core/package.json'));
await writeFile(path.join(out, 'ocr/worker.min.js'), await readFile(path.join(tess, 'dist/worker.min.js'), 'utf8') + '\n;' + await readFile(path.join(root, 'src/ocr-worker-guard.js'), 'utf8'));
// Browser workers with OEM.LSTM_ONLY only load self-contained *-lstm.wasm.js bundles.
for (const name of await readdir(core)) if (/-lstm\.wasm\.js$/.test(name)) await cp(path.join(core, name), path.join(out, 'ocr/core', name));
await writeFile(path.join(out, 'NOTICE.txt'), 'ReadAcross uses Tesseract.js (Apache-2.0), js-tiktoken (MIT), and mdast/micromark (MIT). OCR language data is downloaded only on explicit OCR use.\n');
const options = {
  absWorkingDir: root, entryPoints: ['src/main.ts'], outfile: 'dist/main.js', bundle: true,
  platform: 'browser', format: 'cjs', target: 'es2022', sourcemap: false,
  external: ['obsidian', '@codemirror/state', '@codemirror/view', '@codemirror/language', ...builtinModules],
  logLevel: 'info', minify: !process.argv.includes('--watch'), metafile: true,
};
if (process.argv.includes('--watch')) await (await context(options)).watch();
else {
  const result = await build(options);
  const packageRoots = new Set([tess, core]);
  for (const input of Object.keys(result.metafile.inputs)) {
    if (!input.includes('node_modules/')) continue;
    let directory = path.dirname(path.resolve(root, input));
    while (directory !== path.dirname(directory)) {
      try { await readFile(path.join(directory, 'package.json')); packageRoots.add(directory); break; }
      catch { directory = path.dirname(directory); }
    }
  }
  await mkdir(path.join(out, 'licenses'), { recursive: true });
  const notices = [];
  for (const directory of packageRoots) {
    const pkg = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
    const label = `${pkg.name}@${pkg.version}`;
    const files = (await readdir(directory)).filter(name => /^(licen[cs]e|copying|notice)(?:[.-].*)?$/i.test(name));
    notices.push(`${label}: ${pkg.license || 'see package license'}`);
    const destination = path.join(out, 'licenses', label.replace(/[^a-zA-Z0-9._-]/g, '_'));
    await mkdir(destination, { recursive: true });
    for (const name of files) await cp(path.join(directory, name), path.join(destination, name));
    if (pkg.name === 'franc-min' && !files.length) await cp(path.join(root, 'third-party/franc-min-license.txt'), path.join(destination, 'license'));
  }
  await writeFile(path.join(out, 'NOTICE.txt'), 'ReadAcross third-party software\n\n' + notices.sort().join('\n') + '\n\nFull license notices are included in licenses/. OCR language data downloads on explicit OCR use.\n');
  const manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
  process.stdout.write(`ReadAcross ${manifest.version}: ${out}\n`);
}
