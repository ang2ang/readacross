import { inVault } from './cli.mjs';
import path from 'node:path';
const index = process.argv.indexOf('--vault');
if (index < 0 || !process.argv[index + 1]) throw new Error('请通过 --vault 指定测试库。');
const vault = path.resolve(process.argv[index + 1]);
const result = await inVault(async app => {
  const plugin = app.plugins.plugins.readacross;
  if (!plugin) throw new Error('ReadAcross 未加载');
  const path = app.vault.getMarkdownFiles().map(file => file.path).filter(value => value.startsWith('ReadAcross-Test/') && value.endsWith('/正文测试.md') && app.vault.getFileByPath(value.replace(/[^/]+$/, 'renamed.pdf'))).sort().at(-1);
  if (!path) throw new Error('请先运行 smoke.mjs 生成测试样例');
  const file = app.vault.getFileByPath(path);
  const source = await app.vault.read(file);
  const settings = JSON.stringify(plugin.data.settings);
  const enabled = [...app.plugins.enabledPlugins].sort();
  plugin.data.visibility[path] = false;
  const interruptedPath = path.replace(/[^/]+$/, '恢复测试.md');
  if (!app.vault.getFileByPath(interruptedPath)) await app.vault.create(interruptedPath, 'An interrupted test task resumes only on explicit request.');
  plugin.data.tasks[interruptedPath] = { id:'lifecycle-test', path:interruptedPath, status:'running', total:1, saved:0, failed:0, errors:[] };
  const pdfPath=path.replace(/[^/]+$/,'renamed.pdf');const originalPdfTask=plugin.data.tasks[pdfPath];
  const selection={pages:[2],forceOcr:true,fingerprint:'lifecycle-test-source-fingerprint'};
  plugin.data.tasks[pdfPath]={id:'lifecycle-pdf-test',path:pdfPath,status:'running',total:1,saved:0,failed:0,errors:[],attachment:selection};
  await plugin.persist();
  await app.plugins.disablePlugin('readacross');
  await plugin.persistence;
  const readableWithoutPlugin = (await app.vault.read(file)).includes('> [!readacross]') && !app.plugins.plugins.readacross;
  await app.plugins.enablePluginAndSave('readacross');
  const reloaded = app.plugins.plugins.readacross;
  let resumed;const translate=reloaded.translateFile;
  reloaded.translateFile=async(file,options)=>{resumed={path:file.path,...options};};
  try{await reloaded.resumeTask(pdfPath);}finally{reloaded.translateFile=translate;}
  reloaded.data.visibility[interruptedPath]=false;await reloaded.persist();
  plugin.data.visibility[interruptedPath]=true;await plugin.persist();
  const stored=await reloaded.loadData();
  const checks = {
    '停用插件后保存的双语正文完整': readableWithoutPlugin,
    '重新加载恢复显示状态': reloaded.data.visibility[path] === false,
    '中断任务等待主动继续': reloaded.data.tasks[interruptedPath]?.status === 'interrupted' && reloaded.runners.size === 0,
    '重新加载没有改写笔记': (await app.vault.read(file)) === source,
    '模型设置保持': JSON.stringify(reloaded.data.settings) === settings,
    '其他插件启用状态保持': JSON.stringify([...app.plugins.enabledPlugins].sort()) === JSON.stringify(enabled),
    '重启后继续 PDF 保持原页码与 OCR 选项': resumed?.path===pdfPath&&JSON.stringify(resumed.pages)==='[2]'&&resumed.forceOcr&&resumed.sourceHash===selection.fingerprint,
    '卸载后的迟到保存不会覆盖新实例': stored.visibility[interruptedPath]===false,
  };
  delete reloaded.data.tasks[interruptedPath];
  delete reloaded.data.visibility[interruptedPath];
  if(originalPdfTask)reloaded.data.tasks[pdfPath]=originalPdfTask;else delete reloaded.data.tasks[pdfPath];
  reloaded.data.visibility[path] = true; await reloaded.persist();
  const leaf = app.workspace.getLeaf('tab'); await leaf.openFile(file, { state:{ mode:'preview' } }); await app.workspace.revealLeaf(leaf);
  reloaded.refreshViews(true);
  for (const value of app.workspace.getLeavesOfType('readacross-translation')) value.detach();
  if (Object.values(checks).some(value => !value)) throw new Error(JSON.stringify(checks));
  return { ok:true, path, checks };
}, [], vault);
console.log(JSON.stringify(result, null, 2));
