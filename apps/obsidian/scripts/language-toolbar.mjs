import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { inVault } from './cli.mjs';

const index = process.argv.indexOf('--vault');
if (index < 0 || !process.argv[index + 1]) throw new Error('请通过 --vault 指定测试库。');
const vault = path.resolve(process.argv[index + 1]);
const samples = {
  zh: '这是一篇记录阅读心得的中文笔记。我们希望在阅读时保持安静的界面，不需要翻译已经熟悉的内容。笔记包含自己的思考，也记录了今天学习到的新知识。',
  hant: '這是一篇記錄閱讀心得的中文筆記。我們希望在閱讀時保持安靜的介面，不需要翻譯已經熟悉的內容。筆記包含自己的思考，也記錄了今天學習到的新知識。',
  en: 'This note records what I learned while reading today. The interface should stay quiet when the document is already written in the language I understand. I want to keep my notes and read without unnecessary distractions.',
  fr: 'Cette note rassemble mes réflexions après la lecture. Je souhaite lire tranquillement dans une interface simple, sans traduction lorsque le texte est déjà rédigé dans ma langue. Les idées importantes restent dans mon carnet.',
  ja: 'これは読書の感想を記録する日本語のノートです。すでに自分の言語で書かれている文章を読むときは、翻訳のための表示を隠して、内容に集中したいと思います。大切な考えをここに残します。',
  ko: '이 노트에는 오늘 책을 읽고 배운 내용과 생각이 담겨 있습니다. 이미 익숙한 언어로 작성된 문서를 읽을 때는 번역 도구를 숨기고 내용에 집중하고 싶습니다. 중요한 생각을 여기에 기록합니다.',
};
let requests = 0; let released = false; const waiting = [];
const server = createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json');
  if (request.method === 'GET') {
    if (request.url === '/release') { released = true; waiting.splice(0).forEach(resolve => resolve()); }
    response.end(JSON.stringify({ requests })); return;
  }
  let body = ''; for await (const chunk of request) body += chunk;
  requests++; const text = JSON.parse(body).messages.at(-1).content;
  if (!released) await new Promise(resolve => waiting.push(resolve));
  response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: text } }] }));
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
try {
  console.log(JSON.stringify(await inVault(async (endpoint, samples, app) => {
    const plugin = app.plugins.plugins.readacross;
    if (plugin.runners.size || plugin.starting.size) throw new Error('请先等待当前翻译完成。');
    const previous = { ...plugin.data.settings }; const active = app.workspace.activeLeaf;
    const folder = 'ReadAcross-Test/Language-toolbar-' + new Date().toISOString().replace(/[:.]/g, '-'); await app.vault.createFolder(folder);
    const leaf = app.workspace.getLeaf('tab'); const leaves = [leaf]; const files = [];
    const checks = []; const check = (value, label) => { if (!value) throw new Error(label); checks.push(label); };
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (fn, label) => { const deadline = Date.now() + 15000; while (Date.now() < deadline) { if (await fn()) return; await delay(30); } throw new Error('语言阅读栏检查超时：' + label); };
    const bar = () => leaf.view.containerEl.querySelector('.readacross-toolbar');
    const state = file => plugin.noteLanguages.entries.get(file.path);
    const hidden = () => bar()?.hidden && getComputedStyle(bar()).display === 'none' && bar().getBoundingClientRect().height === 0;
    const control = name => new Promise((resolve, reject) => require('http').get(endpoint.replace(/\/v1$/, '/' + name), response => { let body = ''; response.on('data', chunk => { body += chunk; }); response.on('end', () => resolve(JSON.parse(body))); }).on('error', reject));
    const open = async (file, target) => {
      plugin.data.settings.targetLanguage = target;
      await leaf.openFile(file); await app.workspace.revealLeaf(leaf); plugin.refreshReadingTools();
      await until(() => state(file)?.target === target && !state(file).pending, file.name); await delay(50);
    };
    let work;
    try {
      plugin.data.settings = { ...previous, targetLanguage: '简体中文', baseUrl: endpoint, model: 'language-toolbar-test', tokenizer: 'estimate', secretId: 'readacross-language-test-' + Date.now() };
      const cases = [
        ['同语言中文', samples.zh, '简体中文', true],
        ['英文原文', samples.en, '简体中文', false],
        ['繁体到简体', samples.hant, '简体中文', false],
        ['简体到繁体', samples.zh, '繁體中文', false],
        ['同语言繁体', samples.hant, '繁體中文', true],
        ['同语言英文', samples.en, 'English', true],
        ['同语言法文', samples.fr, 'Français', true],
        ['同语言日文', samples.ja, '日本語', true],
        ['同语言韩文', samples.ko, '한국어', true],
        ['同字母外语', samples.fr, 'English', false],
        ['短文本', '今天读书。', '简体中文', false],
        ['混合内容', samples.zh + '\n\n' + samples.en, '简体中文', false],
        ['长文末尾外语', (samples.zh + '\n\n').repeat(80) + samples.en, '简体中文', false],
        ['忽略元数据与代码', '---\ntitle: ' + samples.en + '\n---\n\n' + samples.zh + '\n\n```text\n' + samples.en + '\n```\n\n![[foreign.png]]', '简体中文', true],
        ['不支持的目标语言', samples.zh, '自定义语言', false],
      ];
      for (const [name, source, target, expected] of cases) {
        const file = await app.vault.create(folder + '/' + name + '.md', source); files.push(file);
        await open(file, target);
        check(!!hidden() === expected, name + (expected ? '：阅读栏整体隐藏且无占位' : '：保留翻译入口'));
        check(await app.vault.read(file) === source, name + '：识别不改写笔记');
      }
      check((await control('metrics')).requests === 0, '语言识别不发送模型请求');
      const chinese = files[0]; await open(chinese, '简体中文');
      const tab = app.setting.pluginTabs.find(tab => tab.id === 'readacross');
      app.setting.open(); app.setting.openTabById('readacross');
      const dropdown = tab.containerEl.querySelector('[aria-label="目标语言"]'); dropdown.value = 'English'; dropdown.dispatchEvent(new Event('change', { bubbles: true })); app.setting.close();
      await until(() => state(chinese)?.target === 'English' && !state(chinese).pending && !bar().hidden, '目标语言实时变化');
      check(!bar().hidden, '设置页改变目标语言后自动恢复阅读栏');
      await open(chinese, '简体中文');
      await leaf.setViewState({ type: 'markdown', state: { file: chinese.path, mode: 'source', source: false } });
      check(hidden(), 'Live Preview 同样收起同语言阅读栏');
      leaf.view.editor.setValue(samples.en); await leaf.view.save();
      await until(() => !state(chinese)?.pending && !bar().hidden, '编辑为外语');
      check(!bar().hidden, '编辑为外语后恢复入口');
      leaf.view.editor.setValue(samples.zh); await leaf.view.save(); await until(() => hidden() && !state(chinese)?.pending, '恢复中文');
      check(hidden(), '恢复同语言正文后重新收起');
      const reader = app.workspace.getLeaf('split', 'vertical'); leaves.push(reader); await reader.openFile(chinese); await reader.setViewState({ type: 'markdown', state: { file: chinese.path, mode: 'preview', source: false } }); plugin.refreshReadingTools(); await delay(150);
      check(leaves.every(pane => pane.view.containerEl.querySelector('.readacross-toolbar')?.hidden), '同篇笔记多个视图同步隐藏'); reader.detach();
      work = plugin.translateFile(chinese);
      await until(() => plugin.runners.has(chinese.path) && !bar().hidden, '主动翻译');
      check(!bar().hidden, '主动翻译同语言笔记时恢复任务控件');
      await until(async () => (await control('metrics')).requests === 1, '请求进入本机模拟服务');
      plugin.controlTask(chinese.path, 'pause'); await delay(150);
      check(!bar().hidden && bar().textContent.includes('已暂停'), '暂停中的任务不隐藏');
      plugin.controlTask(chinese.path, 'stop'); await control('release'); await work; work = undefined;
      await until(() => hidden(), '停止后收起'); check(hidden(), '停止后无译文的同语言笔记收起阅读栏');
      await plugin.translateFile(chinese); await until(() => !bar().hidden && !bar().querySelector('.readacross-visibility').hidden, '保留已保存译文');
      check(!bar().hidden, '已有译文时保留开关，即使原文与目标语言相同');
      check((await control('metrics')).requests === 2, '仅两次主动翻译样例调用本机模拟模型');
      return { ok: true, folder, checks, requests: (await control('metrics')).requests };
    } finally {
      app.setting.close();
      for (const file of files) plugin.controlTask(file.path, 'stop');
      await control('release'); if (work) await work;
      plugin.data.settings = previous;
      for (const path of Object.keys(plugin.data.tasks)) if (path.startsWith(folder + '/')) delete plugin.data.tasks[path];
      for (const path of Object.keys(plugin.data.blockFailures)) if (path.startsWith(folder + '/')) delete plugin.data.blockFailures[path];
      await plugin.persist(); plugin.refreshReadingTools();
      for (const pane of leaves) if (pane.parent) pane.detach(); if (active?.parent) await app.workspace.revealLeaf(active);
    }
  }, [`http://127.0.0.1:${server.address().port}/v1`, samples], vault), null, 2));
} finally { waiting.splice(0).forEach(resolve => resolve()); server.closeAllConnections(); server.close(); }
