import path from 'node:path';
import { inVault } from './cli.mjs';
const index = process.argv.indexOf('--vault');
if (index < 0 || !process.argv[index + 1] || !process.argv.includes('--real-service')) throw new Error('需明确提供 --vault 和 --real-service；此检查会通过当前服务发送内置短样例，使用少量模型额度。');
const vault = path.resolve(process.argv[index + 1]);
console.log(JSON.stringify(await inVault(async (layout, app) => {
  const plugin = app.plugins.plugins.readacross;
  if (plugin.runners.size || plugin.starting.size) throw new Error('请先等待当前任务完成。');
  const settings = JSON.stringify(plugin.data.settings);
  const folder = 'ReadAcross-Test/Structure-' + new Date().toISOString().replace(/[:.]/g, '-'); await app.vault.createFolder(folder);
  const source = Array.from({ length: 13 }, (_, i) => {
    const prefix = layout ? '> '.repeat(i % 4 + 1) : '- ';
    const line = `${prefix}Read [sample ${i}](https://example.com/${i}) with **bold text** and \`code\`.`;
    return layout ? line + '  \n' + prefix + 'Continue reading the next line.' : line;
  }).join('\n');
  const file = await app.vault.create(folder + '/结构恢复.md', source);
  const originalRun = plugin.run; let requests = 0; let batches = 0; let injected = false; let naturalMismatch = false;
  plugin.run = function (path, ...args) {
    const work = originalRun.call(this, path, ...args);
    if (path === file.path) {
      const runner = this.runners.get(path); const transport = runner.transport; const originalRequest = transport.request;
      transport.request = async function (text, system, ...rest) {
        if (requests >= 20) throw new Error('本轮测试请求上限已达到'); requests++;
        if (system.startsWith('Translate each JSON')) batches++;
        let result = await originalRequest.call(this, text, system, ...rest);
        if (!injected && text.includes('⟪RA')) {
          const expected = text.match(/⟪RA\d+⟫/g) || []; const actual = result.match(/⟪RA\d+⟫/g) || [];
          naturalMismatch = JSON.stringify(expected) !== JSON.stringify(actual);
          if (!naturalMismatch) result = result.replace(expected[0], '');
          injected = true;
        }
        return result;
      };
    }
    return work;
  };
  try {
    await plugin.translateFile(file); const text = await app.vault.read(file); const state = plugin.data.tasks[file.path];
    const block = [...plugin.blockIndex(file.path, text).byId.values()][0]; const translated = block.entry?.translation || '';
    const checks = { complete: state.status === 'complete' && state.saved === 1 && !state.failed, textBatchUsed: batches > 0, codePreserved: (translated.match(/`code`/g) || []).length === 13, emphasisPreserved: (translated.match(/\*\*/g) || []).length === 26, hardBreaksPreserved: !layout || (translated.match(/ {2}\n/g) || []).length === 13, nestedQuotesPreserved: !layout || translated.includes('> '.repeat(4)), chineseReturned: /[\u4e00-\u9fff]/.test(translated), noMarkersOrLinks: !/⟪RA\d+⟫|\]\(https?:/.test(translated), settingsUnchanged: JSON.stringify(plugin.data.settings) === settings };
    if (Object.values(checks).some(value => !value)) throw new Error(JSON.stringify({ checks, errors: state.errors }));
    return { ok: true, model: plugin.data.settings.model, folder, requests, textBatches: batches, naturalMarkerMismatch: naturalMismatch, omissionTested: injected, checks };
  } finally { plugin.run = originalRun; delete plugin.data.tasks[file.path]; delete plugin.data.blockFailures[file.path]; await plugin.persist(); }
}, [process.argv.includes('--layout')], vault), null, 2));
