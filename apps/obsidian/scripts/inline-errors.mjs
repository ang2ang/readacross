import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { inVault } from './cli.mjs';

const index = process.argv.indexOf('--vault');
if (index < 0 || !process.argv[index + 1]) throw new Error('请通过 --vault 指定测试库。');
const vault = path.resolve(process.argv[index + 1]);
const calls = new Map(); let recover = false; let attachmentFailed = true;
const server = createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json');
  if (request.method === 'GET') { if (request.url === '/recover') recover = true; if (request.url === '/recover-attachment') attachmentFailed = false; response.end(JSON.stringify(Object.fromEntries(calls))); return; }
  let body = ''; for await (const chunk of request) body += chunk;
  const text = JSON.parse(body).messages.at(-1).content; const count = (calls.get(text) || 0) + 1; calls.set(text, count);
  await new Promise(resolve => setTimeout(resolve, count > 1 ? 300 : 80));
  const fail = request.url.startsWith('/attachment/') && attachmentFailed || text.includes('Failure one source') && count === 1 || text.includes('Failure two source') && !recover;
  response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: fail ? '' : text.replace('Failure one source.', '第一处译文。').replace('Failure two source.', '第二处译文。').replace(/Successful paragraph/g, '译文段落') } }] }));
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const output = process.argv.includes('--screenshots') ? path.resolve('dist/obsidian-review') : '';
if (output) await mkdir(output, { recursive: true });
try {
  const result = await inVault(async (endpoint, output, fixture, app) => {
    let plugin = app.plugins.plugins.readacross;
    if (plugin.runners.size || plugin.starting.size) throw new Error('请等待当前翻译结束后测试。');
    const previous = { ...plugin.data.settings }; const active = app.workspace.activeLeaf;
    const folder = 'ReadAcross-Test/Inline-errors-' + new Date().toISOString().replace(/[:.]/g, '-'); await app.vault.createFolder(folder);
    const settings = { ...previous, baseUrl: endpoint, model: 'inline-errors-test', secretId: 'readacross-unused-inline-test', tokenizer: 'estimate' };
    const source = Array.from({ length: 36 }, (_, i) => i === 5 ? 'Failure one source.' : i === 28 ? 'Failure two source.' : `Successful paragraph ${i}. Keep reading while other paragraphs are translated.`).join('\n\n');
    const file = await app.vault.create(folder + '/逐段重试.md', source); const leaf = app.workspace.getLeaf('tab');
    const checks = []; const check = (value, label) => { if (!value) throw new Error(label); checks.push(label); };
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    let phase = 'initial';
    const until = async fn => { const end = Date.now() + 15000; while (Date.now() < end) { if (fn()) return; await delay(40); } throw new Error('段落错误界面未就绪：' + phase + ' ' + JSON.stringify({ failures: Object.keys(plugin.data.blockFailures[file.path] || {}), widgets: leaf.view.containerEl.querySelectorAll('.readacross-block-error').length, mode: leaf.view.getMode(), runners: plugin.runners.size, task: plugin.data.tasks[file.path]?.status, scroll: leaf.view.previewMode.getScroll(), secondParagraphRendered: [...leaf.view.containerEl.querySelectorAll('.markdown-preview-view p')].some(el => el.textContent === 'Failure two source.') })); };
    const control = name => new Promise((resolve, reject) => require('http').get(endpoint.replace(/\/v1$/, '/' + name), response => { let body = ''; response.on('data', chunk => { body += chunk; }); response.on('end', () => resolve(JSON.parse(body))); }).on('error', reject));
    const errors = () => plugin.data.blockFailures[file.path] || {};
    const body = () => leaf.view.getViewData();
    const block = needle => [...plugin.blockIndex(file.path, body()).byId.values()].find(block => block.text.includes(needle));
    const widget = id => leaf.view.containerEl.querySelector('[data-readacross-block="' + id + '"] .readacross-block-error');
    const scrollLive = async needle => { const cm = leaf.view.editor.cm; cm.dispatch({ effects: cm.constructor.scrollIntoView(cm.state.doc.toString().indexOf(needle), { y: 'center' }) }); await delay(150); };
    let one; let two;
    try {
      plugin.data.settings = settings;
      app.workspace.setActiveLeaf(leaf, { focus: true });
      await leaf.openFile(file); await leaf.setViewState({ type: 'markdown', state: { file: file.path, mode: 'source', source: false } }); await app.workspace.revealLeaf(leaf);
      await plugin.translateFile(file); one = block('Failure one source'); two = block('Failure two source');
      phase = 'initial failures';
      await until(() => Object.keys(errors()).length === 2);
      const originalSuccess = [...plugin.blockIndex(file.path, body()).byId.values()].find(group => group.entry).entry.translation;
      const toolbar = leaf.view.containerEl.querySelector('.readacross-toolbar');
      check(!/已保存|失败|待处理|\d+\s*块/.test(toolbar.textContent), '顶部不展示失败、重试或块数统计');
      phase = 'first Live Preview widget'; await scrollLive('Failure one source'); await until(() => widget(one.id));
      check(widget(one.id).querySelector('button')?.textContent === '重试', 'Live Preview 在失败段落下提供直接重试');
      const button = widget(one.id).querySelector('button'); button.focus(); button.click(); button.click();
      phase = 'retry loading'; await until(() => widget(one.id)?.querySelector('button')?.disabled);
      check(widget(one.id).textContent.includes('正在重新翻译'), '重试只更新本段状态并防止重复点击');
      phase = 'first retry saved'; await until(() => !errors()[one.id] && !plugin.runners.size && !plugin.starting.size);
      check(!!errors()[two.id] && Object.keys(errors()).length === 1, '一段成功后保留另一段的失败和重试入口');
      const firstCounts = await control('counts');
      check(firstCounts['Failure one source.'] === 2 && firstCounts['Failure two source.'] === 1 && Object.entries(firstCounts).filter(([text]) => text.startsWith('Successful')).every(([, count]) => count === 1), '重试仅请求目标段落，已译内容不重复请求');
      check([...plugin.blockIndex(file.path, body()).byId.values()].find(group => group.entry).entry.translation === originalSuccess, '已完成译文保持原样');

      await leaf.setViewState({ type: 'markdown', state: { file: file.path, mode: 'preview', source: false } }); await app.workspace.revealLeaf(leaf); app.workspace.setActiveLeaf(leaf, { focus: true }); await delay(300); leaf.view.previewMode.rerender(true);
      // getScroll() can already be zero while later sections are unmeasured;
      // applyScroll(targetLine) silently stays at the top in that state.
      phase = 'reader ready'; await until(() => leaf.view.previewMode.renderer.rendered === null && Number.isFinite(leaf.view.previewMode.getScroll()));
      const line = body().slice(0, body().indexOf('Failure two source.')).split('\n').length - 1;
      phase = 'reader widget'; leaf.view.containerEl.dispatchEvent(new WheelEvent('wheel', { bubbles: true })); leaf.view.previewMode.applyScroll(line); await until(() => widget(two.id)?.querySelector('button'));
      const paragraph = [...leaf.view.containerEl.querySelectorAll('p')].find(el => el.textContent === 'Failure two source.');
      check(paragraph && widget(two.id).getBoundingClientRect().top >= paragraph.getBoundingClientRect().bottom, '长文阅读模式把错误与重试放在正确原文段落下方');
      widget(two.id).querySelector('button').click();
      phase = 'second retry failed'; await until(() => !plugin.runners.size && !plugin.starting.size && !errors()[two.id]?.retrying);
      const secondCounts = await control('counts');
      check(secondCounts['Failure two source.'] === 2 && !!errors()[two.id], '再次失败仍绑定本段，按钮可再次操作');

      await plugin.persist(); plugin.data.settings = previous; await plugin.persist();
      await app.plugins.disablePlugin('readacross'); await app.plugins.enablePlugin('readacross'); plugin = app.plugins.plugins.readacross;
      check(!!errors()[two.id] && !errors()[two.id].retrying, '重新加载后保留段落错误并解除重试中状态');
      check(JSON.stringify(await control('counts')) === JSON.stringify(secondCounts), '重新加载不自动重试或请求模型');
      plugin.data.settings = settings;
      phase = 'reloaded reader ready'; leaf.view.previewMode.rerender(true); await until(() => leaf.view.previewMode.renderer.rendered === null && Number.isFinite(leaf.view.previewMode.getScroll()));
      phase = 'reloaded reader widget'; leaf.view.containerEl.dispatchEvent(new WheelEvent('wheel', { bubbles: true })); leaf.view.previewMode.applyScroll(line); await until(() => widget(two.id)?.querySelector('button'));
      if (output) {
        const doc = leaf.view.containerEl.ownerDocument; const dark = doc.body.classList.contains('theme-dark'); const light = doc.body.classList.contains('theme-light');
        try {
          for (const theme of ['light', 'dark']) {
            doc.body.classList.toggle('theme-dark', theme === 'dark'); doc.body.classList.toggle('theme-light', theme === 'light'); await delay(100);
            const error = widget(two.id); const source = [...leaf.view.containerEl.querySelectorAll('p')].find(el => el.textContent === 'Failure two source.');
            const rect = source.getBoundingClientRect(); const end = error.getBoundingClientRect();
            const image = await doc.defaultView.electron.remote.getCurrentWindow().capturePage({ x: Math.max(0, Math.floor(rect.left) - 16), y: Math.max(0, Math.floor(rect.top) - 16), width: Math.ceil(Math.max(rect.width, end.width)) + 32, height: Math.ceil(end.bottom - rect.top) + 32 });
            require('fs').writeFileSync(output + '/inline-error-' + theme + '.png', image.toPNG());
          }
        } finally { doc.body.classList.toggle('theme-dark', dark); doc.body.classList.toggle('theme-light', light); }
      }
      await control('recover'); widget(two.id).querySelector('button').focus(); widget(two.id).querySelector('button').click();
      phase = 'second retry saved'; await until(() => !errors()[two.id] && !plugin.runners.size && !plugin.starting.size); await delay(200);
      check(!leaf.view.containerEl.querySelector('.readacross-block-error'), '成功后移除本段错误提示');
      check((body().match(/> \[!readacross\]/g) || []).length === 36 && (await control('counts'))['Failure two source.'] === 3, '段落重试完成整篇且不重复插入');

      const binary = require('fs').readFileSync(fixture);
      const pdf = await app.vault.createBinary(folder + '/失败页.pdf', binary.buffer.slice(binary.byteOffset, binary.byteOffset + binary.byteLength));
      plugin.data.settings = { ...settings, baseUrl: endpoint.replace(/\/v1$/, '/attachment/v1') };
      await plugin.translateFile(pdf, { pages: [2] });
      const indexed = plugin.data.attachments[pdf.path]; const note = app.vault.getFileByPath(indexed.note);
      const side = app.workspace.getLeavesOfType('readacross-translation')[0].view;
      const panel = () => side.contentEl.querySelector('.readacross-sidebar-body');
      phase = 'attachment error'; await until(() => panel()?.querySelector('.readacross-block-error button'));
      check(!!panel().querySelector('.readacross-block-error'), '附件侧栏在失败页原文下显示直接重试');
      await control('recover-attachment'); panel().querySelector('.readacross-block-error button').click();
      phase = 'attachment retry saved'; await until(() => !plugin.runners.size && !plugin.starting.size && !plugin.data.blockFailures[note.path] && panel()?.querySelector('.callout[data-callout="readacross"]'));
      check(!panel().querySelector('.readacross-block-error') && (await app.vault.read(note)).includes('> [!readacross]'), '附件单段重试后立即刷新侧栏译文并撤去错误');
      return { ok: true, folder, checks };
    } finally {
      plugin = app.plugins.plugins.readacross; plugin.controlTask(file.path, 'stop');
      plugin.data.settings = previous;
      for (const name of Object.keys(plugin.data.tasks)) if (name.startsWith(folder + '/')) delete plugin.data.tasks[name];
      for (const name of Object.keys(plugin.data.blockFailures)) if (name.startsWith(folder + '/')) delete plugin.data.blockFailures[name];
      for (const pane of app.workspace.getLeavesOfType('readacross-translation')) pane.detach();
      await plugin.persist();
      if (leaf.parent) leaf.detach(); if (active?.parent) app.workspace.setActiveLeaf(active, { focus: true });
    }
  }, [`http://127.0.0.1:${server.address().port}/v1`, output, fileURLToPath(new URL('../../web/tests/fixtures/reading.pdf', import.meta.url))], vault);
  console.log(JSON.stringify({ ...result, requests: [...calls.values()].reduce((sum, count) => sum + count, 0) }, null, 2));
} finally { server.closeAllConnections(); server.close(); }
