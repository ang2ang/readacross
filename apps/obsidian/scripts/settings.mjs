import { inVault } from './cli.mjs';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
const index = process.argv.indexOf('--vault');
if (index < 0 || !process.argv[index + 1]) throw new Error('请通过 --vault 指定测试库。');
const vault = path.resolve(process.argv[index + 1]);
const result = await inVault(async app => {
  const plugin = app.plugins.plugins.readacross;
  if (plugin.runners.size) throw new Error('请等待翻译任务完成后测试设置页。');
  const previous = { ...plugin.data.settings };
  const originalTestConnection = plugin.testConnection;
  const taskPath = 'ReadAcross-Test/settings-ui-test.md'; const previousTask = plugin.data.tasks[taskPath];
  const tab = app.setting.pluginTabs.find(tab => tab.id === 'readacross');
  const checks = []; const check = (value, label) => { if (!value) throw new Error(label); checks.push(label); };
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  // Obsidian creates invisible select copies to measure option widths.
  const visible = el => el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ?? !!el.offsetWidth;
  const fields = () => [...tab.containerEl.querySelectorAll('.setting-item-control :is(input,select,textarea)')].filter(visible);
  const byLabel = label => tab.containerEl.querySelector('[aria-label="' + label + '"]');
  const advanced = () => tab.containerEl.querySelector('details');
  try {
    plugin.data.settings = { ...previous, baseUrl: 'https://api.example.com/v1', model: 'translation-model' };
    plugin.data.tasks[taskPath] = { id: 'settings-ui', path: taskPath, status: 'failed', total: 1, saved: 0, failed: 1, errors: ['test'] };
    app.setting.open(); app.setting.openTabById('readacross'); tab.advancedOpen = false; tab.display(); await delay(150);
    check(byLabel('目标语言')?.tagName === 'SELECT', '目标语言使用下拉菜单');
    check(byLabel('目标语言').options.length >= 12, '提供常用目标语言选项');
    check(!advanced().open && !visible(byLabel('上下文上限（tokens）')), '请求上限默认折叠，日常设置不显示预算');
    check(!tab.containerEl.textContent.includes('任务与资源') && !tab.containerEl.textContent.includes(taskPath) && !tab.containerEl.textContent.includes('failed'), '设置页不展示任务日志或内部状态');
    check(!tab.containerEl.textContent.includes('data.json') && !tab.containerEl.textContent.includes('SecretStorage'), '设置文案不暴露存储实现细节');
    const rects = fields().map(el => el.getBoundingClientRect());
    check(Math.max(...rects.map(r => r.left)) - Math.min(...rects.map(r => r.left)) < 2 && Math.max(...rects.map(r => r.right)) - Math.min(...rects.map(r => r.right)) < 2, '所有日常输入与下拉菜单左右对齐');
    const contentLeft = tab.containerEl.querySelector('.readacross-settings-content').getBoundingClientRect().left;
    check([...tab.containerEl.querySelectorAll('h2,h3')].every(el => { const range = el.ownerDocument.createRange(); range.selectNodeContents(el); return Math.abs(range.getBoundingClientRect().left - contentLeft) < 2; }), '页面和分组标题的文字与字段标签对齐');
    check(['目标语言','翻译风格'].every(label => { const css = getComputedStyle(byLabel(label)); return css.appearance === 'none' && css.textAlign === 'left' && css.textAlignLast === 'left' && parseFloat(css.borderLeftWidth) > 0; }), '下拉选择与文本输入使用一致的边框和左对齐文字');
    check(fields().every(el => !!el.getAttribute('aria-label')), '表单控件具有可访问名称');
    const testButton = () => [...tab.containerEl.querySelectorAll('button')].find(el => el.textContent === '测试连接' || el.textContent === '正在测试…');
    let finishConnection; let connectionCalls = 0;
    plugin.testConnection = () => { connectionCalls++; return new Promise(resolve => { finishConnection = resolve; }); };
    const tasksBeforeConnection = JSON.stringify(plugin.data.tasks);
    testButton().click();
    check(testButton().disabled && testButton().textContent === '正在测试…', '连接检查进行时禁用按钮并显示进度');
    testButton().click(); check(connectionCalls === 1, '连接检查不会因重复点击发送第二次请求');
    finishConnection(); await delay(0);
    check(!testButton().disabled && tab.containerEl.textContent.includes('连接成功，可以开始翻译'), '连接成功后给出明确反馈并恢复按钮');
    plugin.testConnection = async () => { throw new Error('翻译接口不存在（HTTP 404）。请检查服务地址。'); };
    testButton().click(); await delay(0);
    check(!testButton().disabled && tab.containerEl.textContent.includes('翻译接口不存在（HTTP 404）'), '连接失败直接显示可读原因');
    check(JSON.stringify(plugin.data.tasks) === tasksBeforeConnection, '连接检查不创建或重试笔记任务');
    byLabel('目标语言').value = '日本語'; byLabel('目标语言').dispatchEvent(new Event('change', { bubbles: true })); await plugin.persistence;
    check(plugin.data.settings.targetLanguage === '日本語' && (await plugin.loadData()).settings.targetLanguage === '日本語', '下拉选择保存目标语言');
    byLabel('翻译风格').value = 'Custom'; byLabel('翻译风格').dispatchEvent(new Event('change', { bubbles: true }));
    check(visible(byLabel('翻译要求')), '自定义风格按需显示翻译要求');
    byLabel('翻译风格').value = 'General'; byLabel('翻译风格').dispatchEvent(new Event('change', { bubbles: true }));
    check(!visible(byLabel('翻译要求')), '普通风格隐藏自定义输入');
    advanced().querySelector('summary').click(); await delay(100);
    check(advanced().open && visible(byLabel('上下文上限（tokens）')), '高级设置可显式展开');
    byLabel('上下文上限（tokens）').value = '4096'; byLabel('上下文上限（tokens）').dispatchEvent(new Event('input', { bubbles: true }));
    check(plugin.data.settings.contextTokens === 4096, '高级请求上限仍可手动调整');
    [...advanced().querySelectorAll('button')].find(el => el.textContent === '恢复默认').click();
    check(plugin.data.settings.contextTokens === 8192 && plugin.data.settings.outputTokens === 2048 && plugin.data.settings.tokenizer === 'auto', '一键恢复安全默认值');
    check(plugin.data.settings.targetLanguage === '日本語' && plugin.data.settings.baseUrl === 'https://api.example.com/v1', '恢复请求参数不改变服务和语言');
    plugin.data.settings.targetLanguage = 'Esperanto'; tab.display();
    check(byLabel('目标语言').value === 'Esperanto', '兼容保留旧版自定义语言');
    tab.advancedOpen = false; tab.display();
    const width = tab.containerEl.style.width; const flex = tab.containerEl.style.flex;
    try {
      tab.containerEl.style.width = '420px'; tab.containerEl.style.flex = '0 0 420px'; await delay(100);
      check(fields().every(el => { const row = el.closest('.setting-item'); return el.getBoundingClientRect().top >= row.querySelector('.setting-item-info').getBoundingClientRect().bottom - 1; }), '窄面板自动改为上下排列');
      check(tab.containerEl.scrollWidth <= tab.containerEl.clientWidth + 1, '窄面板没有横向溢出');
    } finally { tab.containerEl.style.width = width; tab.containerEl.style.flex = flex; }
    return { ok: true, checks };
  } finally {
    plugin.testConnection = originalTestConnection;
    plugin.data.settings = previous;
    if (previousTask) plugin.data.tasks[taskPath] = previousTask; else delete plugin.data.tasks[taskPath];
    await plugin.persist(); tab.advancedOpen = false; tab.display(); app.setting.close();
  }
}, [], vault);
console.log(JSON.stringify(result, null, 2));
if (process.argv.includes('--screenshots')) {
  const output = path.resolve('dist/obsidian-review'); await mkdir(output, { recursive: true });
  try {
    await inVault(async app => {
      const plugin = app.plugins.plugins.readacross; const original = plugin.data.settings;
      const tab = app.setting.pluginTabs.find(tab => tab.id === 'readacross');
      app.setting.open(); app.setting.openTabById('readacross');
      try { plugin.data.settings = { ...original, baseUrl: 'https://api.example.com/v1', model: 'translation-model', targetLanguage: '简体中文', promptStyle: 'General' }; tab.advancedOpen = false; tab.display(); }
      finally { plugin.data.settings = original; }
      // Settings may live in a separate native window. Use its document and
      // capture that window rather than a blank/hidden main workspace.
      const doc = tab.containerEl.ownerDocument;
      const style = doc.createElement('style'); style.textContent = '.mod-settings .vertical-tab-header{display:none!important}'; doc.head.append(style);
      globalThis.__readacrossSettingsCapture = { doc, style, dark: doc.body.classList.contains('theme-dark'), light: doc.body.classList.contains('theme-light') };
    }, [], vault);
    for (const theme of ['light', 'dark']) await inVault(async (destination, theme) => {
      const { doc } = globalThis.__readacrossSettingsCapture; const win = doc.defaultView;
      doc.body.classList.toggle('theme-dark', theme === 'dark'); doc.body.classList.toggle('theme-light', theme === 'light');
      const browserWindow = win.electron.remote.getCurrentWindow(); browserWindow.show(); browserWindow.focus();
      await new Promise(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
      const screenshot = await browserWindow.capturePage(); require('fs').writeFileSync(destination, screenshot.toPNG());
    }, [output + (theme === 'light' ? '/settings.png' : '/settings-dark.png'), theme], vault);
    console.log('Screenshots: ' + output);
  } finally {
    await inVault(app => {
      const state = globalThis.__readacrossSettingsCapture;
      if (state) { state.style.remove(); state.doc.body.classList.toggle('theme-dark', state.dark); state.doc.body.classList.toggle('theme-light', state.light); delete globalThis.__readacrossSettingsCapture; }
      app.setting.pluginTabs.find(tab => tab.id === 'readacross').display(); app.setting.close();
    }, [], vault);
  }
}
