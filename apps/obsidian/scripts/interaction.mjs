import { inVault } from './cli.mjs';
import path from 'node:path';
const index = process.argv.indexOf('--vault');
if (index < 0 || !process.argv[index + 1]) throw new Error('请通过 --vault 指定测试库。');
const vault = path.resolve(process.argv[index + 1]);
console.log(JSON.stringify(await inVault(async app => {
  const plugin = app.plugins.plugins.readacross;
  const source = app.vault.getMarkdownFiles().filter(file => file.path.startsWith('ReadAcross-Test/') && file.name === '正文测试.md').sort((a,b)=>a.path.localeCompare(b.path)).at(-1);
  if (!source) throw new Error('请先运行正文冒烟测试。');
  const folder=source.parent.path;const checks=[];
  const check=(value,label)=>{if(!value)throw new Error(label);checks.push(label);};
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const until=async fn=>{const end=Date.now()+30000;while(Date.now()<end){if(fn())return;await delay(100);}throw new Error('阅读视图未完成渲染，请保持目标 vault 前台。');};
  const text=Array.from({length:45},(_,i)=>{
    const meta={version:1,id:`interaction-${i}`,sourceHash:'qa',generatedHash:'qa',language:'简体中文',model:'qa',locator:{type:'markdown'}};
    return `<!-- readacross:source ${JSON.stringify({version:1,id:meta.id})} -->\nSource paragraph ${i}. Reading position and cursor test.\n<!-- /readacross:source -->\n\n<!-- readacross:translation ${JSON.stringify(meta)} -->\n> [!readacross] 译文\n> 交互测试段落 ${i}。\n\n<!-- /readacross:translation -->`;
  }).join('\n\n');
  const filePath=folder+'/交互测试-'+Date.now()+'.md';
  const file=app.vault.getFileByPath(filePath)||await app.vault.create(filePath,text);
  for(const old of app.workspace.getLeavesOfType('markdown').filter(value=>value.view.file?.path.startsWith('ReadAcross-Test/')&&value.view.file.name.startsWith('交互测试'))){await old.view.save();old.detach();}
  for(const old of app.workspace.getLeavesOfType('readacross-translation'))old.detach();
  const leaf=app.workspace.getLeaf('tab');await leaf.openFile(file,{state:{mode:'source',source:false}});await app.workspace.revealLeaf(leaf);await delay(300);
  plugin.data.visibility[file.path]=true;plugin.refreshViews(true);
  const editor=leaf.view.editor;const original=editor.getValue();
  await plugin.mutate(file,value=>value+'\n\nUndo verification.');editor.undo();
  check(editor.getValue()===original,'插件写入可以撤销');
  const sourceOffset=original.indexOf('Source paragraph 20.');const cursor=editor.offsetToPos(sourceOffset+10);
  editor.setCursor(cursor);editor.scrollIntoView({from:cursor,to:cursor},true);await delay(200);
  plugin.toggle(file.path);await delay(200);
  check(JSON.stringify(editor.getCursor())===JSON.stringify(cursor),'关闭译文保留原文光标位置');
  plugin.toggle(file.path);await delay(200);
  const translatedOffset=original.indexOf('交互测试段落 20');editor.setCursor(editor.offsetToPos(translatedOffset));
  plugin.toggle(file.path);await delay(200);
  check(editor.posToOffset(editor.getCursor())<original.lastIndexOf('<!-- readacross:translation',translatedOffset),'译文中的光标移至可见原文');
  plugin.toggle(file.path);await leaf.view.save();
  const second=app.workspace.getLeaf('split','vertical');await second.openFile(file);await second.setViewState({type:'markdown',state:{file:file.path,mode:'preview'}});await app.workspace.revealLeaf(second);second.view.previewMode.rerender(true);await delay(500);
  plugin.toggle(file.path);await delay(200);
  check([leaf,second].every(value=>value.view.containerEl.classList.contains('readacross-translations-hidden'))&&!editor.cm.dom.textContent.includes('交互测试段落'),'同篇笔记的多个视图同步开关');
  plugin.toggle(file.path);await delay(200);
  const preview=second.view.containerEl.querySelector('.markdown-preview-view');
  await until(()=>Number.isFinite(second.view.previewMode.getScroll())&&[...preview.querySelectorAll('p')].some(el=>el.textContent.startsWith('Source paragraph')));
  await delay(100);
  preview.dispatchEvent(new WheelEvent('wheel',{bubbles:true}));
  second.view.previewMode.applyScroll(original.slice(0,sourceOffset).split('\n').length-1);
  const paragraphAt=()=>[...preview.querySelectorAll('p')].find(el=>el.textContent.startsWith('Source paragraph 20.'));
  await until(paragraphAt);
  // Preserve the first visible source paragraph; paragraphs below the anchor
  // naturally move when the translation between them is removed.
  const paragraph=paragraphAt();preview.scrollTop+=paragraph.getBoundingClientRect().top-preview.getBoundingClientRect().top-4;preview.dispatchEvent(new Event('scroll'));
  preview.dispatchEvent(new WheelEvent('wheel',{bubbles:true}));
  await delay(250);
  const anchor=paragraphAt();
  if(!anchor)throw new Error('阅读位置样例没有渲染');
  const before=anchor.getBoundingClientRect().top;const viewport=preview.getBoundingClientRect().top;const toolbar=second.view.containerEl.querySelector('.readacross-toolbar').textContent;const line=second.view.previewMode.getScroll();const pixels=preview.scrollTop;plugin.toggle(file.path);await delay(200);
  await until(paragraphAt);const after=paragraphAt().getBoundingClientRect().top;
  if(Math.abs(after-before)>=25)throw new Error('阅读位置变化：'+JSON.stringify({before,after,viewportBefore:viewport,viewportAfter:preview.getBoundingClientRect().top,toolbarBefore:toolbar,toolbarAfter:second.view.containerEl.querySelector('.readacross-toolbar').textContent,connected:anchor.isConnected,lineBefore:line,lineAfter:second.view.previewMode.getScroll(),pixelsBefore:pixels,pixelsAfter:preview.scrollTop,text:anchor.textContent}));
  check(true,'阅读模式切换保持原文阅读位置');
  plugin.toggle(file.path);
  const dark=document.body.classList.contains('theme-dark');const light=document.body.classList.contains('theme-light');
  try{
    document.body.classList.remove('theme-light');document.body.classList.add('theme-dark');await delay(100);
    const bar=second.view.containerEl.querySelector('.readacross-toolbar');
    check(!!bar&&getComputedStyle(bar).color!==getComputedStyle(bar).backgroundColor,'深色主题工具栏具有可见文本');
  }finally{document.body.classList.toggle('theme-dark',dark);document.body.classList.toggle('theme-light',light);}
  second.detach();await leaf.view.save();await plugin.persist();
  await app.workspace.revealLeaf(leaf);
  return {ok:true,path:file.path,checks};
},[],vault),null,2));
