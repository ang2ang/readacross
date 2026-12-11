import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { inVault } from './cli.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vaultArg = process.argv.indexOf('--vault');
if (vaultArg < 0 || !process.argv[vaultArg + 1]) throw new Error('请通过 --vault /absolute/path/to/vault 明确指定测试库。');
const vault = path.resolve(process.argv[vaultArg + 1]);
const ocr = process.argv.includes('--ocr');
let count = 0;
const server = createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/count') { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ count })); return; }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') { response.writeHead(404).end(); return; }
  let body = ''; for await (const chunk of request) body += chunk;
  const data = JSON.parse(body); count++;
  const text = data.messages.at(-1).content;
  await new Promise(resolve => setTimeout(resolve, text.includes('Latest waiting source') ? 2000 : 150));
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: text.replace(/⟪RA\d+⟫|[A-Za-z]+/g, word => word.startsWith('⟪') ? word : '测试译文') } }] }));
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
try {
  const result = await inVault(async (root, endpoint, withOcr, app) => {
    const fs = require('fs'); const path = require('path');
    const plugin = app.plugins.plugins.readacross;
    if (!plugin) throw new Error('ReadAcross 尚未加载');
    const previous = JSON.parse(JSON.stringify(plugin.data.settings));
    const folder = 'ReadAcross-Test/' + new Date().toISOString().replace(/[:.]/g, '-');
    const checks = [];
    const check = (condition, label) => { if (!condition) throw new Error(label); checks.push(label); };
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (condition, label) => { const deadline = Date.now() + 30000; while (Date.now() < deadline) { if (condition()) return; await delay(100); } throw new Error(label); };
    const requestCount = () => new Promise((resolve, reject) => require('http').get(endpoint.replace(/\/v1$/, '/count'), response => { let body=''; response.on('data',chunk=>{body+=chunk;});response.on('end',()=>resolve(JSON.parse(body).count)); }).on('error',reject));
    await app.vault.createFolder('ReadAcross-Test').catch(() => {});
    await app.vault.createFolder(folder);
    try {
      // Retried UI runs should not accumulate split panes and background PDF
      // renderers. Close only our generated test views, saving their contents.
      for (const leaf of app.workspace.getLeavesOfType('markdown').filter(leaf=>leaf.view.file?.path.startsWith('ReadAcross-Test/') && (['正文测试.md','写入保护.md','内嵌附件菜单.md','恢复测试.md'].includes(leaf.view.file.name)||leaf.view.file.name.startsWith('交互测试')))) { await leaf.view.save();leaf.detach(); }
      for (const leaf of app.workspace.getLeavesOfType('readacross-translation')) leaf.detach();
      plugin.data.settings = { ...previous, baseUrl: endpoint, model: 'readacross-smoke', secretId: 'readacross-test-unused-key', tokenizer: 'estimate', targetLanguage: '简体中文' };
      const image = fs.readFileSync(path.join(root, '../web/tests/fixtures/ocr.png'));
      await app.vault.createBinary(folder + '/ocr.png', image.buffer.slice(image.byteOffset, image.byteOffset + image.byteLength));
      const pdf = fs.readFileSync(path.join(root, '../web/tests/fixtures/reading.pdf'));
      await app.vault.createBinary(folder + '/reading.pdf', pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength));
      const note = await app.vault.create(folder + '/正文测试.md', '---\ntags: [readacross-test]\n---\n\n# Reading\n\nHello paragraph with [[原文链接]] and `code`.\n\n- First item\n- Second item\n\n| Name | Value |\n| --- | --- |\n| Hello | world |\n\n$$x+y$$\n\n![[' + folder + '/ocr.png]]\n\n![[' + folder + '/reading.pdf#page=2]]\n');
      const leaf = app.workspace.getLeaf('tab');
      await leaf.openFile(note, { state: { mode: 'source', source: false } });
      await app.workspace.revealLeaf(leaf);
      await delay(200);
      await plugin.translateFile(note);
      await leaf.view.save(); await delay(250);
      const translated = leaf.view.editor.getValue();
      const countBeforeToggle = await requestCount();
      check(translated.includes('> [!readacross]'), '正文译文已持久化');
      check(translated.includes('[[原文链接]]') && translated.includes('`code`') && translated.includes('$$x+y$$'), '双链、代码、公式保持');
      const translationBodies=[...translated.matchAll(/<!-- readacross:translation [\s\S]*?<!-- \/readacross:translation -->/g)].map(match=>match[0]);
      check(translationBodies.some(body=>body.includes('原文链接'))&&translationBodies.every(body=>!body.includes('[[原文链接]]')),'新译文保存链接文字，原文保留双链语法');
      check(!Object.keys(plugin.data.attachments).some(value => value.startsWith(folder)), '正文翻译未触发附件');
      check(plugin.data.tasks[note.path].saved >= 4 && plugin.data.tasks[note.path].failed === 0, '真实请求与逐块保存通过');
      const cm = leaf.view.editor.cm;
      check(leaf.view.getState().mode === 'source' && leaf.view.getState().source !== true, '当前为 Live Preview');
      check(!cm.dom.textContent.includes('readacross:source') && !cm.dom.textContent.includes('readacross:translation'), 'Live Preview 默认隐藏元数据');
      plugin.toggle(note.path); await delay(200);
      check(!cm.dom.textContent.includes('测试译文'), 'Live Preview 关闭后隐藏译文');
      check(leaf.view.editor.getValue() === translated, '切换开关不改正文');
      plugin.toggle(note.path); await delay(200);
      check(cm.dom.textContent.includes('测试译文'), 'Live Preview 再次开启显示译文');
      await leaf.setViewState({ type: 'markdown', state: { file: note.path, mode: 'source', source: true } });
      plugin.toggle(note.path); await delay(200);
      check(leaf.view.editor.cm.dom.textContent.includes('测试译文'), '源码模式始终保留完整译文');
      plugin.toggle(note.path);
      await leaf.view.save();
      // Use the user's mode-switch command. Changing the source-mode preference
      // and reader mode together can race Obsidian's initial preview renderer.
      app.workspace.setActiveLeaf(leaf,{focus:true});
      app.commands.executeCommandById('markdown:toggle-preview');
      await until(()=>leaf.view.getMode()==='preview','未切换至阅读模式');
      await app.workspace.revealLeaf(leaf);
      const preview = () => leaf.view.containerEl.querySelector('.markdown-preview-view'); if (preview()) { preview().scrollTop = 0; preview().dispatchEvent(new Event('scroll')); }
      // The native source-to-reader transition can defer its initial render in
      // newer Obsidian windows. Re-render only after the mode has settled.
      await delay(200); leaf.view.previewMode.rerender(true);
      await until(() => !!preview()?.querySelector('.callout[data-callout="readacross"]'), '阅读模式渲染未就绪');
      plugin.toggle(note.path); await delay(150);
      check([...preview().querySelectorAll('.callout[data-callout="readacross"]')].every(el => getComputedStyle(el).display === 'none'), '阅读模式关闭后隐藏译文');
      plugin.toggle(note.path); await delay(150);
      await until(() => [...preview().querySelectorAll('.callout[data-callout="readacross"]')].some(el => getComputedStyle(el).display !== 'none'), '阅读模式重新显示未就绪');
      check(true, '阅读模式再次开启显示译文');
      const saved = await app.vault.read(note);
      await plugin.translateFile(note); check(await app.vault.read(note) === saved, '重复执行没有重复插入');
      check(await requestCount() === countBeforeToggle, '开关与重复执行均未新增模型请求');
      const attachment = app.vault.getFileByPath(folder + '/reading.pdf');
      await plugin.translateFile(attachment, { page: 2 });
      const indexed = plugin.data.attachments[attachment.path];
      check(!!indexed, '独立 PDF 已生成关联笔记');
      const companion = await app.vault.read(app.vault.getFileByPath(indexed.note));
      check(companion.includes('"page":2') && companion.includes('> [!readacross]') && companion.includes('/reading.pdf#page=2|'), '指定 PDF 页翻译与回查链接已保存');
      check(!companion.includes('"page":1'), '指定页未翻译其他页');
      const renamed = folder + '/renamed.pdf';
      await app.vault.rename(attachment, renamed); await delay(400);
      // Vault.rename deliberately bypasses Obsidian's user link-update prompt;
      // keep our own generated embed valid after exercising the rename event.
      await app.vault.process(note,text=>text.replace('/reading.pdf#page=2', '/renamed.pdf#page=2'));
      check(plugin.data.attachments[renamed]?.note === indexed.note, '附件重命名维护关联');
      check((await app.vault.read(app.vault.getFileByPath(indexed.note))).includes('/renamed.pdf#page=2|'), '关联笔记更新来源与页码回查');
      delete plugin.data.attachments[renamed];
      await plugin.viewAttachment(attachment);
      check(plugin.data.attachments[renamed]?.note === indexed.note, '索引丢失后从关联笔记恢复');
      const sidebar=app.workspace.getLeavesOfType('readacross-translation')[0]?.view.containerEl;
      check(!!sidebar?.querySelector('a.internal-link')&&!sidebar.querySelector('.callout[data-callout="readacross"] .callout-content a'),'附件侧栏保留来源与页码链接，译文没有链接');
      if (withOcr) {
        await plugin.translateFile(app.vault.getFileByPath(folder + '/ocr.png'));
        const result = plugin.data.attachments[folder + '/ocr.png'];
        check(!!result && (await app.vault.read(app.vault.getFileByPath(result.note))).includes('> [!readacross]'), '图片本地 OCR 和翻译已保存');
        for (const name of ['scanned.pdf', 'mixed.pdf']) {
          const bytes = fs.readFileSync(path.join(root, 'tests/fixtures', name));
          const source = await app.vault.createBinary(folder + '/' + name, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
          await plugin.translateFile(source, { all: true });
          const expected = name === 'mixed.pdf' ? 2 : 1;
          check(plugin.data.tasks[source.path].saved === expected && plugin.data.tasks[source.path].failed === 0, name + ' 真实提取／OCR 已保存');
        }
        const canvas = document.createElement('canvas'); canvas.width = 400; canvas.height = 200;
        const context = canvas.getContext('2d'); context.fillStyle = 'white'; context.fillRect(0, 0, 400, 200);
        const blank = Buffer.from(canvas.toDataURL('image/png').split(',')[1], 'base64');
        const blankFile = await app.vault.createBinary(folder + '/blank.png', blank.buffer.slice(blank.byteOffset, blank.byteOffset + blank.byteLength));
        const beforeBlank = await requestCount();
        await plugin.translateFile(blankFile);
        check(await requestCount() === beforeBlank && plugin.data.tasks[blankFile.path].saved === 0, '无文字图片未调用翻译或生成虚构译文');
      }
      const safety = await app.vault.create(folder + '/写入保护.md', 'Original source paragraph.');
      await leaf.openFile(safety, { state: { mode: 'source', source: false } }); await delay(150);
      await app.workspace.revealLeaf(leaf);
      await plugin.translateFile(safety);
      const editor = leaf.view.editor;
      const edit = (before, after) => { const text = editor.getValue(); const from = text.indexOf(before); if (from < 0) throw new Error('测试编辑范围不存在'); editor.replaceRange(after, editor.offsetToPos(from), editor.offsetToPos(from + before.length)); };
      edit('> 测试译文', '> 人工修订保留'); edit('Original source paragraph.', 'Edited source paragraph.');
      let update = plugin.translateFile(safety);
      await until(() => [...document.querySelectorAll('.modal button')].some(button => button.textContent === '保留当前译文'), '人工修订比较未出现');
      [...document.querySelectorAll('.modal button')].find(button => button.textContent === '保留当前译文').click();
      await update; check(editor.getValue().includes('人工修订保留'), '人工修订可以拒绝替换');
      update = plugin.translateFile(safety);
      await until(() => [...document.querySelectorAll('.modal button')].some(button => button.textContent === '接受新译文'), '重新比较未出现');
      [...document.querySelectorAll('.modal button')].find(button => button.textContent === '接受新译文').click();
      await update; check(!editor.getValue().includes('人工修订保留'), '接受比较后替换人工修订');
      edit('Edited source paragraph.', 'Latest waiting source.');
      const beforeLate = await requestCount(); update = plugin.translateFile(safety);
      while (await requestCount() === beforeLate) await delay(20);
      edit('Latest waiting source.', 'Edited while request was in flight.');
      await update;
      check(editor.getValue().includes('Edited while request was in flight.') && plugin.data.tasks[safety.path].failed === 1, '请求期间的新编辑保留，迟到译文不覆盖');
      await leaf.view.save();
      await plugin.persist();
      return { ok: true, folder, checks, tasks: Object.fromEntries(Object.entries(plugin.data.tasks).filter(([name]) => name.startsWith(folder))) };
    } finally {
      plugin.data.settings = previous;
      for (const key of Object.keys(plugin.data.tasks)) if (key.startsWith(folder + '/') && !plugin.runners.has(key)) delete plugin.data.tasks[key];
      for (const key of Object.keys(plugin.data.blockFailures || {})) if (key.startsWith(folder + '/')) delete plugin.data.blockFailures[key];
      await plugin.persist(); plugin.refreshViews();
    }
  }, [root, endpoint, ocr], vault, ocr ? 300000 : 120000);
  console.log(JSON.stringify({ ...result, modelRequests: count }, null, 2));
} finally { server.close(); }
