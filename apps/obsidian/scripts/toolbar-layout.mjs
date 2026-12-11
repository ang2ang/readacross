import path from 'node:path';
import { inVault } from './cli.mjs';

const index = process.argv.indexOf('--vault');
if (index < 0 || !process.argv[index + 1]) throw new Error('请通过 --vault 指定测试库。');
const vault = path.resolve(process.argv[index + 1]);
console.log(JSON.stringify(await inVault(async app => {
  const plugin = app.plugins.plugins.readacross;
  if (plugin.runners.size || plugin.starting.size) throw new Error('有翻译任务运行，跳过测试。');
  const previousTarget = plugin.data.settings.targetLanguage;
  const active = app.workspace.activeLeaf;
  const folder = 'ReadAcross-Test/Toolbar-layout-' + new Date().toISOString().replace(/[:.]/g, '-');
  await app.vault.createFolder(folder);
  const text = Array.from({ length: 80 }, (_, n) => `Reading paragraph ${n}. Keep the translation button visible while reading and editing this long English note.`).join('\n\n');
  const file = await app.vault.create(folder + '/英文长文.md', text);
  const chinese = await app.vault.create(folder + '/中文笔记.md', '这是一篇记录阅读心得的中文笔记。我们希望在阅读时保持安静的界面，不需要翻译已经熟悉的内容。笔记包含自己的思考，也记录了今天学习到的新知识。');
  const leaf = app.workspace.getLeaf('tab'); const leaves = [leaf];
  const checks = []; const check = (value, label) => { if (!value) throw new Error(label); checks.push(label); };
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (fn, label) => { const end = Date.now() + 10000; while (Date.now() < end) { if (fn()) return; await delay(30); } throw new Error('工具栏布局检查超时：' + label); };
  const visibleButton = view => {
    const el = view.containerEl.querySelector('.readacross-translate-action');
    if (!el || el.hidden) return false;
    const r = el.getBoundingClientRect(); const host = view.containerEl.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.top < host.top || r.bottom > host.bottom) return false;
    const hit = view.containerEl.ownerDocument.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return hit === el || el.contains(hit);
  };
  try {
    plugin.data.settings.targetLanguage = '简体中文';
    for (const mode of ['live', 'source', 'reading']) {
      await leaf.openFile(file);
      await leaf.setViewState({ type: 'markdown', state: { file: file.path, mode: mode === 'reading' ? 'preview' : 'source', source: mode === 'source' } });
      app.workspace.setActiveLeaf(leaf, { focus: true }); plugin.refreshReadingTools();
      await until(() => visibleButton(leaf.view), mode + ' 初始入口');
      if (mode !== 'reading') {
        leaf.view.editor.setCursor(leaf.view.editor.lastLine(), 0); leaf.view.editor.focus();
        const cm = leaf.view.editor.cm;
        cm.dispatch({ effects: cm.constructor.scrollIntoView(cm.state.doc.length, { y: 'end' }) });
      } else {
        const scroller = leaf.view.containerEl.querySelector('.markdown-preview-view');
        scroller.scrollTop = scroller.scrollHeight;
      }
      // overflow:hidden still allows programmatic/selection-induced scrolling.
      // The old toolbar was a sibling of a full-height editor *inside* this
      // container; scrolling it by one toolbar height clips every control.
      leaf.view.contentEl.scrollTop = 10000;
      await delay(200);
      check(visibleButton(leaf.view), mode + '：编辑器聚焦及外层滚动后按钮仍可见、可点击');
      check(leaf.view.contentEl.scrollTop === 0, mode + '：正文外层不因工具栏产生额外滚动范围');
      const bar = leaf.view.containerEl.querySelector('.readacross-toolbar');
      check(bar.parentElement === leaf.view.contentEl.parentElement, mode + '：工具栏位于正文滚动容器外');
      const style = getComputedStyle(bar);
      check(parseFloat(style.paddingTop) === 0 && parseFloat(style.paddingBottom) === 0, mode + '：原生双值页边距不产生多余的上下留白');
    }
    await leaf.openFile(chinese); plugin.refreshReadingTools();
    await until(() => leaf.view.containerEl.querySelector('.readacross-toolbar')?.hidden, '中文隐藏');
    check(leaf.view.containerEl.querySelector('.readacross-toolbar').getBoundingClientRect().height === 0, '同语言笔记仍整体隐藏、无占位');
    await leaf.openFile(file); plugin.refreshReadingTools(); await until(() => visibleButton(leaf.view), '切回英文');
    check(visibleButton(leaf.view), '从中文切回英文恢复翻译入口');
    const second = app.workspace.getLeaf('split', 'vertical'); leaves.push(second);
    await second.openFile(file); app.workspace.setActiveLeaf(second, { focus: true }); plugin.refreshReadingTools();
    await until(() => leaves.every(item => visibleButton(item.view)), '分屏');
    for (const item of leaves) item.view.contentEl.scrollTop = 10000;
    await delay(150);
    check(leaves.every(item => visibleButton(item.view)), '分屏窄窗格中两个入口均可见、可点击');
    second.detach();
    check(await app.vault.read(file) === text, '布局及语言识别不改写笔记');
    return { ok: true, path: folder, checks };
  } finally {
    plugin.data.settings.targetLanguage = previousTarget;
    for (const item of leaves) if (item.parent) item.detach();
    if (active?.parent) app.workspace.setActiveLeaf(active, { focus: true });
    plugin.refreshReadingTools();
  }
}, [], vault), null, 2));
