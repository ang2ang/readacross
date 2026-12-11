import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { inVault } from './cli.mjs';

const index = process.argv.indexOf('--vault');
if (index < 0 || !process.argv[index + 1]) throw new Error('请通过 --vault 指定测试库。');
const vault = path.resolve(process.argv[index + 1]);
let requests = 0;
const server = createServer(async (request, response) => {
  let body = ''; for await (const chunk of request) body += chunk;
  const data = JSON.parse(body); requests++;
  await new Promise(resolve => setTimeout(resolve, 350));
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: data.messages.at(-1).content.replace(/Reading anchor/g, '译文段落') } }] }));
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
try {
  const result = await inVault(async (endpoint, modes, app) => {
    const plugin = app.plugins.plugins.readacross;
    if (plugin.runners.size || plugin.starting.size) throw new Error('有翻译任务运行，跳过测试。');
    const previous = { ...plugin.data.settings }; const active = app.workspace.activeLeaf;
    const folder = 'ReadAcross-Test/Reading-position-' + new Date().toISOString().replace(/[:.]/g, '-');
    await app.vault.createFolder(folder);
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    let phase = 'setup';
    const until = async fn => {
      const end = Date.now() + 15000; while (Date.now() < end) { if (fn()) return; await delay(40); }
      const diagnostic = leaves.filter(leaf => leaf.parent).map(leaf => {
        const view = leaf.view; const renderer = view.previewMode.renderer; const scroll = view.containerEl.querySelector('.markdown-preview-view');
        return { mode: view.getMode(), shown: view.containerEl.isShown(), height: scroll?.clientHeight, scrollTop: scroll?.scrollTop, scrollHeight: scroll?.scrollHeight, sections: renderer.sections.length, measured: renderer.sections.filter(section => section.computed).length, lastTextMatches: renderer.lastText === renderer.text, line: view.previewMode.getScroll(), target: plugin.data.settings.targetLanguage, visibility: view.containerEl.ownerDocument.visibilityState };
      });
      throw new Error('测试阅读视图未就绪：' + phase + ' ' + JSON.stringify(diagnostic));
    };
    const checks = []; const samples = []; const leaves = []; const files = [];
    const text = Array.from({ length: 38 }, (_, i) => `Reading anchor ${i}. ` + 'Keep reading this paragraph while the translation is saved in the background. '.repeat(4)).join('\n\n');
    try {
      plugin.data.settings = { ...previous, baseUrl: endpoint, model: 'reading-position-test', secretId: 'readacross-unused-scroll-test', tokenizer: 'estimate' };
      for (const mode of modes) {
        phase = mode + ':open';
        const file = await app.vault.create(folder + '/' + mode + '.md', text); files.push(file);
        const primary = app.workspace.getLeaf('tab'); leaves.push(primary);
        await primary.openFile(file);
        await primary.setViewState({ type: 'markdown', state: { file: file.path, mode: mode === 'reading' ? 'preview' : 'source', source: mode === 'source' } });
        await app.workspace.revealLeaf(primary);
        app.workspace.setActiveLeaf(primary, { focus: true });
        if (primary.view.getMode() === 'preview') primary.view.previewMode.rerender(true);
        await delay(300);
        let reader;
        if (mode === 'split') {
          reader = app.workspace.getLeaf('split', 'vertical'); leaves.push(reader); await reader.openFile(file);
          await reader.setViewState({ type: 'markdown', state: { file: file.path, mode: 'preview', source: false } });
          await app.workspace.revealLeaf(reader); app.workspace.setActiveLeaf(reader, { focus: true }); reader.view.previewMode.rerender(true); await delay(300);
        }
        primary.view.editor.setCursor({ line: 0, ch: 0 }); await delay(200);
        const panes = [primary, ...(reader ? [reader] : [])]; let anchor = 18;
        const needle = () => 'Reading anchor ' + anchor + '.';
        const position = leaf => {
          const view = leaf.view;
          if (view.getMode() === 'source') {
            const cm = view.editor.cm; const offset = cm.state.doc.toString().indexOf(needle());
            return cm.coordsAtPos(offset)?.top - cm.scrollDOM.getBoundingClientRect().top;
          }
          const scroller = view.containerEl.querySelector('.markdown-preview-view');
          const paragraph = [...scroller.querySelectorAll('p')].find(el => el.textContent.startsWith(needle()) && !el.closest('.callout'));
          return paragraph ? paragraph.getBoundingClientRect().top - scroller.getBoundingClientRect().top : NaN;
        };
        const scroll = async leaf => {
          const view = leaf.view; const value = view.getViewData(); const offset = value.indexOf(needle());
          phase = mode + ':scroll:' + anchor + ':' + view.getMode();
          view.containerEl.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
          if (view.getMode() === 'source') view.editor.cm.dispatch({ effects: view.editor.cm.constructor.scrollIntoView(offset, { y: 'start', yMargin: 8 }) });
          else {
            // applyScroll silently does nothing before native sections are
            // measured. Wait for a real scroll position before the test's
            // initial/manual navigation; saved-output drift checks stay strict.
            phase += ':measure'; await until(() => Number.isFinite(view.previewMode.getScroll()));
            view.previewMode.applyScroll(value.slice(0, offset).split('\n').length - 1);
          }
          phase += ':position';
          await until(() => Number.isFinite(position(leaf)) && (view.getMode() === 'preview' || position(leaf) >= -10 && position(leaf) < 80));
          if (view.getMode() === 'preview') {
            const scroller = view.containerEl.querySelector('.markdown-preview-view');
            // Native line estimates span hidden comment sections. Finish the
            // user scroll at the actual source paragraph, not a preceding one.
            for (let i = 0; i < 4; i++) {
              view.containerEl.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
              scroller.scrollTop += position(leaf) - 8; await delay(40);
            }
            view.containerEl.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
            await until(() => Number.isFinite(position(leaf)) && position(leaf) >= -10 && position(leaf) < 80);
          }
        };
        for (const pane of panes) await scroll(pane);
        await delay(200);
        let expected = panes.map(position); let moved = false; let largestDrift = 0;
        const work = plugin.translateFile(file);
        try {
          while (plugin.runners.has(file.path) || plugin.starting.has(file.path)) {
            await delay(80);
            for (let i = 0; i < panes.length; i++) {
              const actual = position(panes[i]); const drift = Math.abs(actual - expected[i]);
              if (!Number.isFinite(actual) || drift > 40) {
                const view = panes[i].view; const pending = plugin.readingPositions.pending.get(view);
                throw new Error(JSON.stringify({ mode, anchor, pane: i, saved: plugin.data.tasks[file.path]?.saved, before: expected[i], after: Number.isFinite(actual) ? actual : 'outside viewport', nativeLine: view.currentMode.getScroll(), pendingLine: pending?.line, renderedTextMatches: pending?.text === view.previewMode.get(), sourceLine: view.getViewData().slice(0, view.getViewData().indexOf(needle())).split('\n').length - 1, block: pending?.block && { top: pending.block.top, text: pending.block.text.slice(0,60), connected: pending.block.element.isConnected, current: pending.block.element.getBoundingClientRect().top - view.containerEl.querySelector('.markdown-preview-view').getBoundingClientRect().top, cls: pending.block.element.className } }));
              }
              largestDrift = Math.max(largestDrift, drift);
            }
            if (!moved && plugin.data.tasks[file.path]?.saved >= 8) {
              anchor = 26; for (const pane of panes) await scroll(pane); await delay(100); expected = panes.map(position); moved = true;
            }
          }
          await work; await delay(250);
          const task = plugin.data.tasks[file.path];
          if (task.saved !== 38 || task.failed) throw new Error(mode + ' 没有完整保存测试译文');
          if (panes.some(pane => pane.view.getMode() === 'preview' && pane.view.containerEl.querySelector('.readacross-error-slot:empty'))) throw new Error('无错误的原文不应插入空的错误容器，避免干扰原生阅读器定位');
          if (!moved) throw new Error('未覆盖翻译途中主动滚动');
          if (app.workspace.activeLeaf !== (reader || primary)) throw new Error('写入抢走了当前视图焦点');
          samples.push({ mode, saved: task.saved, largestDrift: Math.round(largestDrift * 10) / 10 });
          checks.push(mode + '：逐块保存保持原文位置、途中滚动生效、不抢焦点');
        } finally { plugin.controlTask(file.path, 'stop'); await work; }
        for (const pane of panes) pane.detach();
      }
      return { ok: true, folder, checks, samples };
    } finally {
      for (const file of files) { plugin.controlTask(file.path, 'stop'); delete plugin.data.tasks[file.path]; }
      for (const leaf of leaves) if (leaf.parent) leaf.detach();
      plugin.data.settings = previous; await plugin.persist();
      if (active?.parent) await app.workspace.revealLeaf(active);
    }
  }, [`http://127.0.0.1:${server.address().port}/v1`, process.argv.includes('--live-only') ? ['live'] : process.argv.includes('--reading-only') ? ['reading'] : ['live', 'reading', 'split', 'source']], vault);
  console.log(JSON.stringify({ ...result, requests }, null, 2));
} finally { server.closeAllConnections(); server.close(); }
