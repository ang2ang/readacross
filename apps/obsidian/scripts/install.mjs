import fs from 'node:fs';
import path from 'node:path';
import { inVault } from './cli.mjs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const value = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
if (!value('--vault')) throw new Error('请通过 --vault /absolute/path/to/vault 明确指定安装目标。');
const vault = path.resolve(value('--vault'));
const source = path.join(root, 'dist');
const rollback = args.includes('--rollback');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const explicitBackup = value('--backup');

// This same function runs directly, or inside Obsidian through its developer CLI.
// The CLI route uses the app's vault access and verifies the complete path before
// touching any files; it never selects a same-named vault by assumption.
async function operation(fs, path, vault, source, rollback, stamp, explicitBackup, app) {
  if (app && path.resolve(app.vault.adapter.getBasePath()) !== vault) throw new Error('CLI 连接的 vault 路径与授权目标不一致，安装已停止。');
  const config = path.join(vault, '.obsidian');
  if (!fs.statSync(config).isDirectory()) throw new Error('目标不是 Obsidian vault。');
  const destination = path.join(config, 'plugins', 'readacross');
  const backups = path.join(config, 'readacross-test-backups');
  const enabledPath = path.join(config, 'community-plugins.json');
  const readEnabled = () => fs.existsSync(enabledPath) ? JSON.parse(fs.readFileSync(enabledPath, 'utf8')) : [];
  const enabled = readEnabled();
  if (!Array.isArray(enabled) || enabled.some(id => typeof id !== 'string')) throw new Error('插件启用配置格式异常，安装已停止。');
  if (rollback) {
    const candidates = fs.existsSync(backups) ? fs.readdirSync(backups).sort().reverse() : [];
    const backup = explicitBackup ? path.resolve(explicitBackup) : candidates.map(name => path.join(backups, name)).find(dir => fs.existsSync(path.join(dir, 'installation.json')));
    if (!backup || !backup.startsWith(backups + path.sep)) throw new Error('没有找到此 vault 的有效安装备份。');
    const record = JSON.parse(fs.readFileSync(path.join(backup, 'installation.json'), 'utf8'));
    if (record.vault !== vault) throw new Error('备份不属于目标 vault。');
    if (app?.plugins.plugins.readacross) await app.plugins.disablePlugin('readacross');
    if (fs.existsSync(destination)) {
      const manifest = JSON.parse(fs.readFileSync(path.join(destination, 'manifest.json'), 'utf8'));
      if (manifest.id !== 'readacross') throw new Error('安装目录包含其他插件，拒绝移除。');
      fs.rmSync(destination, { recursive: true });
    }
    if (record.existed) fs.cpSync(path.join(backup, 'plugin'), destination, { recursive: true });
    const current = readEnabled().filter(id => id !== 'readacross');
    if (record.enabled) current.push('readacross');
    fs.writeFileSync(enabledPath, JSON.stringify(current, null, 2) + '\n');
    if (app) { await app.plugins.loadManifests(); if (record.enabled && record.existed) await app.plugins.enablePluginAndSave('readacross'); }
    return { ok: true, action: 'rollback', vault, backup, existed: record.existed };
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'manifest.json'), 'utf8'));
  if (manifest.id !== 'readacross') throw new Error('构建产物 ID 不正确。');
  const backup = path.join(backups, stamp);
  fs.mkdirSync(backup, { recursive: true });
  const existed = fs.existsSync(destination);
  if (existed) {
    const old = JSON.parse(fs.readFileSync(path.join(destination, 'manifest.json'), 'utf8'));
    if (old.id !== 'readacross') throw new Error('同名目录包含其他插件，拒绝覆盖。');
    fs.cpSync(destination, path.join(backup, 'plugin'), { recursive: true });
  }
  if (fs.existsSync(enabledPath)) fs.copyFileSync(enabledPath, path.join(backup, 'community-plugins.json'));
  fs.writeFileSync(path.join(backup, 'installation.json'), JSON.stringify({ vault, existed, enabled: enabled.includes('readacross'), version: manifest.version }, null, 2));
  if (app?.plugins.plugins.readacross) await app.plugins.disablePlugin('readacross');
  fs.mkdirSync(destination, { recursive: true });
  // Merge the built assets so existing settings and downloaded language data stay.
  for (const name of ['main.js', 'manifest.json', 'styles.css', 'versions.json', 'NOTICE.txt', 'licenses', 'ocr']) fs.cpSync(path.join(source, name), path.join(destination, name), { recursive: true });
  if (app) {
    await app.plugins.loadManifests();
    await app.plugins.enablePluginAndSave('readacross');
    if (!app.plugins.plugins.readacross) throw new Error('文件已安装，但插件未成功加载；备份路径：' + backup);
  } else {
    if (!enabled.includes('readacross')) enabled.push('readacross');
    fs.writeFileSync(enabledPath, JSON.stringify(enabled, null, 2) + '\n');
  }
  return { ok: true, action: 'install', vault, destination, backup, version: manifest.version, live: !!app };
}

if (args.includes('--via-cli')) {
  const wrapper = new Function(`return async function(vault,source,rollback,stamp,backup,app) { return (${operation.toString()})(require('fs'),require('path'),vault,source,rollback,stamp,backup,app); }`)();
  try { console.log(JSON.stringify(await inVault(wrapper, [vault, source, rollback, stamp, explicitBackup || null], vault), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
} else {
  try { console.log(JSON.stringify(await operation(fs, path, vault, source, rollback, stamp, explicitBackup, null), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
