import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { transform } from 'esbuild';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
const execute = promisify(execFile);
async function focusVault(vault) {
  if (process.platform !== 'darwin') return;
  const config = JSON.parse(await readFile(path.join(homedir(), 'Library/Application Support/obsidian/obsidian.json'), 'utf8'));
  const id = Object.entries(config.vaults || {}).find(([, value]) => path.resolve(value.path) === vault)?.[0];
  if (!id) throw new Error('无法按完整路径定位要置前的 vault；可手动置前后省略 --focus。');
  await execute('open', [`obsidian://open?vault=${encodeURIComponent(id)}`]);
  // In versions with separate Settings windows, opening a vault URI can leave
  // the reader in the background. Focus the guarded vault's native main window.
  await evaluate(`JSON.stringify((() => {
    if (require('path').resolve(app.vault.adapter.getBasePath()) !== ${JSON.stringify(vault)}) throw new Error('置前目标路径不一致');
    const target = window.electron.remote.getCurrentWindow(); target.show(); target.focus(); return true;
  })())`, vault);
}
export async function evaluate(code, vault) {
  const compact = (await transform(code, { minify: true, target: 'es2022' })).code;
  const { stdout, stderr } = await execute('obsidian', [`vault=${path.basename(vault)}`, 'eval', `code=${compact}`], { timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
  const text = stdout.trim().replace(/^=>\s*/, '');
  if (!text) throw new Error(`CLI 没有返回可验证结果。${stderr}`);
  try { return JSON.parse(text); } catch { throw new Error(`CLI 返回异常：${text.slice(0, 1000)}`); }
}
export async function inVault(fn, args, vault, timeout = 120000) {
  const focus = process.argv.includes('--focus');
  if (focus) await focusVault(vault);
  let focusedAt = Date.now();
  const key = `__readacrossJob${Date.now()}${Math.random().toString(16).slice(2)}`;
  const code = `(() => {
    if (require('path').resolve(app.vault.adapter.getBasePath()) !== ${JSON.stringify(vault)}) throw new Error('CLI vault 路径与授权目标不一致');
    globalThis[${JSON.stringify(key)}] = { pending: true };
    Promise.resolve().then(() => (${fn.toString()})(...${JSON.stringify(args)}, app)).then(result => { globalThis[${JSON.stringify(key)}] = { pending:false, result }; }, error => { globalThis[${JSON.stringify(key)}] = { pending:false, error: String(error?.stack || error) }; });
    return JSON.stringify({started:true});
  })()`;
  await evaluate(code, vault);
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250));
    const state = await evaluate(`JSON.stringify(globalThis[${JSON.stringify(key)}] || {error:'CLI 状态丢失'})`, vault);
    if (state.error) { await evaluate(`JSON.stringify(delete globalThis[${JSON.stringify(key)}])`, vault); throw new Error(state.error); }
    if (!state.pending) {
      await evaluate(`JSON.stringify(delete globalThis[${JSON.stringify(key)}])`, vault);
      return state.result;
    }
    if (focus && Date.now() - focusedAt >= 5000) { await focusVault(vault); focusedAt = Date.now(); }
  }
  throw new Error('CLI 操作仍在进行；请检查应用状态，不要盲目重复执行。');
}
