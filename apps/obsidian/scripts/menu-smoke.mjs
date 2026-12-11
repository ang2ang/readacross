import { inVault } from './cli.mjs';
import path from 'node:path';
const index = process.argv.indexOf('--vault');
if (index < 0 || !process.argv[index + 1]) throw new Error('请通过 --vault 指定测试库。');
const vault = path.resolve(process.argv[index + 1]);
console.log(JSON.stringify(await inVault(async app => {
  const plugin = app.plugins.plugins.readacross;
  const source = app.vault.getMarkdownFiles().filter(file => file.path.startsWith('ReadAcross-Test/') && file.name === '正文测试.md' && app.vault.getFileByPath(file.parent.path + '/renamed.pdf')).sort((a,b)=>a.path.localeCompare(b.path)).at(-1);
  if (!source) throw new Error('请先完成正文／附件冒烟测试，生成菜单样例。');
  const folder = source.parent.path;
  const hostPath = folder + '/内嵌附件菜单.md';
  const host = app.vault.getFileByPath(hostPath) || await app.vault.create(hostPath, `![[${folder}/ocr.png]]\n\n![[${folder}/renamed.pdf#page=2]]\n`);
  const original = await app.vault.read(host);
  const beforeTasks = JSON.stringify(plugin.data.tasks);
  const leaf = app.workspace.getLeaf('tab'); await leaf.openFile(host, { state:{mode:'preview'} }); await app.workspace.revealLeaf(leaf);
  const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
  const until = async (fn,label) => { const deadline=Date.now()+10000;while(Date.now()<deadline){if(fn())return;await delay(100);}throw new Error(label); };
  const checks = [];let MenuType;
  for (const [name, expected] of [['ocr.png','识别并翻译图片'],['renamed.pdf','翻译引用页（第 2 页）']]) {
    const scroller=leaf.view.containerEl.querySelector('.markdown-preview-view');
    if(scroller){scroller.scrollTop=name.endsWith('pdf')?scroller.scrollHeight:0;scroller.dispatchEvent(new Event('scroll'));}
    await until(()=>leaf.view.containerEl.querySelector(`.internal-embed[src*="${name}"]`),name+' 嵌入未渲染');
    const embed=leaf.view.containerEl.querySelector(`.internal-embed[src*="${name}"]`);
    const target=embed.querySelector('img')||embed;
    // macOS may render Menu through Electron, outside the DOM. Inspect the
    // actual menu constructed by the event handler, then close it explicitly.
    const original = plugin.fileMenu; let captured;
    plugin.fileMenu = function(menu,...args) { const result=original.call(this,menu,...args);captured=menu;MenuType=menu.constructor;return result; };
    try {
      target.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:400,clientY:300}));
      await until(()=>captured && [...captured.dom.querySelectorAll('.menu-item-title')].some(el=>el.textContent.includes(expected)),name+' 翻译菜单未出现');
    } finally { plugin.fileMenu=original;captured?.hide(); }
    checks.push(name+' 上下文菜单正确');
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await delay(100);
  }
  if(await app.vault.read(host)!==original || JSON.stringify(plugin.data.tasks)!==beforeTasks) throw new Error('显示上下文菜单不应更改笔记或启动翻译');
  checks.push('菜单不会改写原笔记或启动任务');
  const photoPath=folder+'/Menu image.png';
  if(!app.vault.getFileByPath(photoPath))await app.vault.createBinary(photoPath,await app.vault.readBinary(app.vault.getFileByPath(folder+'/ocr.png')));
  const syntaxPath=folder+'/附件语法菜单.md';
  const syntax=app.vault.getFileByPath(syntaxPath)||await app.vault.create(syntaxPath,`![[${folder}/ocr.png|280]]\n\n![caption](<${photoPath}> "title")\n\n![reference][asset]\n\n[asset]: ${photoPath.replace(/ /g,'%20')}\n`);
  const syntaxText=await app.vault.read(syntax);await leaf.openFile(syntax,{state:{mode:'source',source:false}});await app.workspace.revealLeaf(leaf);
  for(const [needle,expected,label] of [['ocr.png|280',folder+'/ocr.png','Wiki 图片宽度别名'],['Menu image.png',photoPath,'带空格与标题的 Markdown 图片'],['reference',photoPath,'引用式 Markdown 图片']]){
    leaf.view.editor.setCursor(leaf.view.editor.offsetToPos(syntaxText.indexOf(needle)+1));
    const menu=new MenuType();const original=plugin.fileMenu;let target;
    plugin.fileMenu=function(menu,file,...args){target=file.path;return original.call(this,menu,file,...args);};
    try{app.workspace.trigger('editor-menu',menu,leaf.view.editor,leaf.view);}finally{plugin.fileMenu=original;}
    if(target!==expected)throw new Error(label+' 目标解析错误');checks.push(label+' 上下文菜单正确');
  }
  if((await app.vault.read(syntax))!==syntaxText||JSON.stringify(plugin.data.tasks)!==beforeTasks)throw new Error('附件语法菜单触发了写入或翻译');
  return {ok:true,host:hostPath,checks};
}, [], vault),null,2));
