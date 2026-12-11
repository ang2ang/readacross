import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { inVault } from './cli.mjs';

const index = process.argv.indexOf('--vault');
if (index < 0 || !process.argv[index + 1]) throw new Error('请通过 --vault 指定测试库。');
const vault = path.resolve(process.argv[index + 1]);
const recovered = new Set(); const calls = new Map();
const normalize = text => text.replace(/⟪RA\d+⟫/g, '').replace(/\s*\n\s*/g, ' ').replace(/>/g, '').replace(/Reading line|Reply|Second line|Another paragraph|bold text|guide/g, '测试译文');
const server = createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json');
  const kind = request.url.split('/')[1];
  if (request.method === 'GET') { recovered.add(kind); response.end('{}'); return; }
  let raw = ''; for await (const chunk of request) raw += chunk;
  const messages = JSON.parse(raw).messages; const text = messages.at(-1).content;
  const key = kind + ':' + (messages[0].content.startsWith('Translate each JSON') ? 'text' : 'protected');
  calls.set(key, (calls.get(key) || 0) + 1);
  const translate = value => recovered.has(kind) ? normalize(value) : '# Unexpected heading';
  const result = messages[0].content.startsWith('Translate each JSON')
    ? JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text)).map(([key, value]) => [key, translate(value)])))
    : translate(text);
  await new Promise(resolve => setTimeout(resolve, 80));
  response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: result } }] }));
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
try {
  console.log(JSON.stringify(await inVault(async (endpoint, app) => {
    const plugin = app.plugins.plugins.readacross;
    if (plugin.runners.size || plugin.starting.size) throw new Error('请等待当前翻译完成。');
    const previous = { ...plugin.data.settings }; const active = app.workspace.activeLeaf;
    const folder = 'ReadAcross-Test/Format-retry-' + new Date().toISOString().replace(/[:.]/g, '-');
    await app.vault.createFolder(folder);
    const checks = []; const check = (value, label) => { if (!value) throw new Error(label); checks.push(label); };
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (fn, label) => { const end = Date.now() + 15000; while (Date.now() < end) { if (fn()) return; await delay(40); } throw new Error('格式重试检查超时：' + label); };
    const control = kind => new Promise((resolve, reject) => require('http').get(endpoint + '/' + kind, response => { response.resume(); response.on('end', resolve); }).on('error', reject));
    const leaf = app.workspace.getLeaf('tab');
    const cases = [
      ['hard', '强制换行', 'Reading line one.  \nReading line two.  \nReading line three.', 'source'],
      ['quotes', '嵌套引用', Array.from({ length: 11 }, (_, level) => '> '.repeat(level + 1) + `Reply ${level} with **bold text** and [guide](https://example.com).\n` + '> '.repeat(level + 1) + '\n' + '> '.repeat(level + 1) + 'Another paragraph.').join('\n'), 'preview'],
    ];
    try {
      for (const [kind, name, source, mode] of cases) {
        plugin.data.settings = { ...previous, baseUrl: endpoint + '/' + kind + '/v1', model: 'format-retry-test', tokenizer: 'estimate', secretId: 'readacross-unused-format-test' };
        const file = await app.vault.create(folder + '/' + name + '.md', source);
        app.workspace.setActiveLeaf(leaf, { focus: true }); await leaf.openFile(file);
        await leaf.setViewState({ type: 'markdown', state: { file: file.path, mode, source: false } });
        app.workspace.setActiveLeaf(leaf, { focus: true }); await delay(300);
        if (mode === 'preview') leaf.view.previewMode.rerender(true);
        await plugin.translateFile(file);
        const block = () => [...plugin.blockIndex(file.path, leaf.view.getViewData()).byId.values()][0];
        const id = block().id;
        const widget = () => leaf.view.containerEl.querySelector('[data-readacross-block="' + id + '"] .readacross-block-error');
        await until(() => widget()?.querySelector('button'), name + ' 错误按钮');
        check(/Markdown 结构/.test(plugin.data.blockFailures[file.path][id].message) && !block().entry, name + '：错误格式没有保存，显示本段重试');
        await control(kind);
        const button = widget().querySelector('button'); button.focus(); button.click(); button.click();
        await until(() => !plugin.runners.size && !plugin.starting.size && !!block().entry, name + ' 重试保存');
        await until(() => !widget(), name + ' 提示移除');
        const saved = block();
        check(saved.text === source && /测试译文/.test(saved.entry.translation), name + '：真实点击重试保存译文且原文不变');
        check(!plugin.data.blockFailures[file.path] && plugin.data.tasks[file.path].status === 'complete', name + '：清除本段失败状态');
        check((leaf.view.getViewData().match(/> \[!readacross\]/g) || []).length === 1, name + '：重复点击没有重复插入');
        check(kind === 'hard' ? (saved.entry.translation.match(/ {2}\n/g) || []).length === 2 : saved.entry.translation.includes('> '.repeat(11)) && (saved.entry.translation.match(/\*\*/g) || []).length === 22, name + '：换行或全部引用层级及粗体保留');
      }
      return { ok: true, folder, checks };
    } finally {
      for (const file of Object.keys(plugin.data.tasks)) if (file.startsWith(folder + '/')) { plugin.controlTask(file, 'stop'); delete plugin.data.tasks[file]; }
      for (const file of Object.keys(plugin.data.blockFailures)) if (file.startsWith(folder + '/')) delete plugin.data.blockFailures[file];
      plugin.data.settings = previous; await plugin.persist();
      if (leaf.parent) leaf.detach(); if (active?.parent) app.workspace.setActiveLeaf(active, { focus: true });
    }
  }, [`http://127.0.0.1:${server.address().port}`], vault), null, 2));
  console.log(JSON.stringify({ requests: Object.fromEntries(calls) }));
} finally { server.closeAllConnections(); server.close(); }
