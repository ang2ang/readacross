import { inVault } from './cli.mjs';
import path from 'node:path';
const index = process.argv.indexOf('--vault');
if (index < 0 || !process.argv[index + 1]) throw new Error('请通过 --vault 指定测试库。');
const vault = path.resolve(process.argv[index + 1]);
console.log(JSON.stringify(await inVault(async app => {
  const plugin = app.plugins.plugins.readacross;
  const entries = Object.entries(plugin.data.tasks).filter(([key]) => key.startsWith('ReadAcross-Test/'));
  if (entries.some(([key]) => plugin.runners.has(key))) throw new Error('仍有测试任务运行，未清理。');
  const untouched = () => JSON.stringify({ settings: plugin.data.settings, attachments: plugin.data.attachments, visibility: plugin.data.visibility, tasks: Object.fromEntries(Object.entries(plugin.data.tasks).filter(([key]) => !key.startsWith('ReadAcross-Test/'))) });
  const before = untouched(); let backup;
  if (entries.length) {
    backup = app.vault.configDir + '/readacross-test-backups/test-tasks-' + new Date().toISOString().replace(/[:.]/g, '-');
    await app.vault.adapter.mkdir(backup);
    await app.vault.adapter.write(backup + '/tasks.json', JSON.stringify(Object.fromEntries(entries), null, 2));
    for (const [key] of entries) delete plugin.data.tasks[key];
    await plugin.persist(); plugin.refreshViews();
  }
  if (untouched() !== before) throw new Error('非测试状态发生变化。');
  return { ok: true, removedTestTasks: entries.length, backup, otherStatePreserved: true, notesAndTranslationsPreserved: true };
}, [], vault), null, 2));
