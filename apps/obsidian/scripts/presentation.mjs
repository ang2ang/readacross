import { inVault } from './cli.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
const index=process.argv.indexOf('--vault');
if(index<0||!process.argv[index+1])throw new Error('请通过 --vault 指定测试库。');
const vault=path.resolve(process.argv[index+1]);
const result=await inVault(async app=>{
  const plugin=app.plugins.plugins.readacross;
  const candidates=app.vault.getMarkdownFiles().filter(file=>file.path.startsWith('ReadAcross-Test/')&&file.name==='正文测试.md').sort((a,b)=>b.path.localeCompare(a.path));
  let file;let original;
  for(const candidate of candidates){const text=await app.vault.read(candidate);if(text.includes('> [!readacross] 译文 · ')){file=candidate;original=text;break;}}
  if(!file)throw new Error('需要一份旧版带重复标题的正文测试笔记。');
  const checks=[];const check=(value,label)=>{if(!value)throw new Error(label);checks.push(label);};
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const until=async fn=>{const end=Date.now()+30000;while(Date.now()<end){if(fn())return;await delay(100);}throw new Error('测试视图未渲染，请保持目标 vault 窗口位于前台。');};
  const leaf=app.workspace.getLeaf('tab');await leaf.openFile(file);await leaf.setViewState({type:'markdown',state:{file:file.path,mode:'preview',source:false}});await app.workspace.revealLeaf(leaf);leaf.view.previewMode.rerender(true);
  plugin.data.visibility[file.path]=true;plugin.refreshViews(true);
  const preview=leaf.view.containerEl.querySelector('.markdown-preview-view');preview.scrollTop=0;preview.dispatchEvent(new Event('scroll'));
  await until(()=>preview.querySelector('.callout[data-callout="readacross"]'));
  const rendered=()=>[...preview.querySelectorAll('.callout[data-callout="readacross"]')];
  check(rendered().every(el=>getComputedStyle(el.querySelector('.callout-title')).display==='none'),'阅读模式隐藏旧版每块标题与图标');
  check(rendered().every(el=>{const css=getComputedStyle(el);return parseFloat(css.paddingLeft)===0&&parseFloat(css.borderLeftWidth)===0&&css.backgroundColor==='rgba(0, 0, 0, 0)';}),'译文移除卡片背景、边框与缩进');
  check(rendered().every(el=>{const css=getComputedStyle(el,'::before');return css.content!=='none'&&parseFloat(css.width)===2&&parseFloat(css.insetInlineStart)<0;}),'译文通过正文外侧细线区分，不增加文字缩进');
  const sourceParagraph=()=>[...preview.querySelectorAll('p')].find(el=>el.textContent.startsWith('Hello paragraph')&&!el.closest('.callout'));
  const translationParagraph=()=>rendered().map(el=>el.querySelector('.callout-content p')).find(Boolean);
  await until(()=>sourceParagraph()&&translationParagraph());
  const source=sourceParagraph();const translated=translationParagraph();
  check(Math.abs(source.getBoundingClientRect().left-leaf.view.containerEl.querySelector('.readacross-toolbar-content').getBoundingClientRect().left)<3,'阅读栏与正文左边缘对齐');
  check(source.querySelectorAll('a').length>0,'原文链接保留可点击导航');
  check(rendered().every(el=>!el.querySelector('.callout-content a'))&&translated.textContent.includes('原文链接'),'旧译文保留链接文字，移除可点击链接');
  if(Math.abs(source.getBoundingClientRect().left-translated.getBoundingClientRect().left)>=2){
    const chain=el=>{const values=[];for(let i=0;el&&i<5;i++,el=el.parentElement){const css=getComputedStyle(el);values.push({tag:el.tagName,cls:el.className,left:el.getBoundingClientRect().left,margin:css.margin,padding:css.padding});}return values;};
    throw new Error('原文与译文左边缘未对齐：'+JSON.stringify({source:chain(source),translation:chain(translated)}));
  }
  check(true,'原文与译文左边缘对齐');
  check(!leaf.view.containerEl.querySelector('.readacross-toolbar .readacross-language'),'阅读栏不展示译文语言标签');
  const themes={dark:document.body.classList.contains('theme-dark'),light:document.body.classList.contains('theme-light')};
  // Computed colors may be color(srgb ...) after color-mix(), not rgb(...).
  const channels=color=>{const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const context=canvas.getContext('2d');context.fillStyle=color;context.fillRect(0,0,1,1);return [...context.getImageData(0,0,1,1).data].slice(0,3);};
  const luminance=color=>channels(color).map(v=>{const s=v/255;return s<=.04045?s/12.92:((s+.055)/1.055)**2.4;}).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
  try{
    for(const theme of ['light','dark']){
      document.body.classList.toggle('theme-dark',theme==='dark');document.body.classList.toggle('theme-light',theme==='light');await delay(150);
      const probe=document.body.createDiv();probe.style.backgroundColor='var(--background-primary)';probe.style.display='none';
      const a=luminance(getComputedStyle(translated).color),b=luminance(getComputedStyle(probe).backgroundColor);probe.remove();
      check((Math.max(a,b)+.05)/(Math.min(a,b)+.05)>=4.5,theme+' 主题译文正文对比度通过');
      check(getComputedStyle(translated).color!==getComputedStyle(source).color,theme+' 主题译文颜色与原文可区分');
    }
  }finally{document.body.classList.toggle('theme-dark',themes.dark);document.body.classList.toggle('theme-light',themes.light);}
  await leaf.setViewState({type:'markdown',state:{file:file.path,mode:'source',source:false}});await app.workspace.revealLeaf(leaf);leaf.view.editor.setCursor({line:0,ch:0});leaf.view.editor.blur();
  await until(()=>leaf.view.editor.cm.dom.querySelector('.callout[data-callout="readacross"]'));
  check([...leaf.view.editor.cm.dom.querySelectorAll('.callout[data-callout="readacross"] .callout-title')].every(el=>getComputedStyle(el).display==='none'),'Live Preview 同样隐藏逐块标题');
  check(!leaf.view.editor.cm.dom.querySelector('.callout[data-callout="readacross"] .callout-content a'),'Live Preview 译文同样不带可点击链接');
  const before=await app.vault.read(file);plugin.toggle(file.path);await delay(150);plugin.toggle(file.path);await delay(150);
  check(before===original&&(await app.vault.read(file))===original,'旧笔记直接获得新样式，开关不改写内容');
  await leaf.setViewState({type:'markdown',state:{file:file.path,mode:'preview',source:false}});await app.workspace.revealLeaf(leaf);await plugin.persist();
  return {ok:true,path:file.path,checks};
},[],vault);
console.log(JSON.stringify(result,null,2));
if(process.argv.includes('--screenshots')){
  const output=path.resolve('dist/obsidian-review');await mkdir(output,{recursive:true});
  const execute=promisify(execFile);
  try{
    await inVault(async(sourcePath,app)=>{
      const source=app.vault.getFileByPath(sourcePath);const text=(await app.vault.read(source)).replace(/^!\[\[[^\]\n]+\]\][ \t]*$/gm,'');
      const samplePath=source.parent.path+'/阅读样式对照.md';const sample=app.vault.getFileByPath(samplePath)||await app.vault.create(samplePath,text);
      const leaf=app.workspace.activeLeaf;await leaf.openFile(sample);await leaf.setViewState({type:'markdown',state:{file:sample.path,mode:'preview',source:false}});await app.workspace.revealLeaf(leaf);
      const style=document.createElement('style');
      style.textContent='.workspace-split.mod-left-split,.workspace-split.mod-right-split,.workspace-ribbon.mod-left{display:none!important}.workspace-tab-header-container{visibility:hidden!important}.workspace-leaf:not(.readacross-qa-view){visibility:hidden!important}';
      const el=leaf.view.containerEl.closest('.workspace-leaf');el.classList.add('readacross-qa-view');document.head.append(style);
      globalThis.__readacrossPresentation={style,el,dark:document.body.classList.contains('theme-dark'),light:document.body.classList.contains('theme-light')};
      document.body.classList.remove('theme-dark');document.body.classList.add('theme-light');leaf.view.previewMode.rerender(true);
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    },[result.path],vault);
    await execute('obsidian',[`vault=${path.basename(vault)}`,'dev:screenshot',`path=${output}/light.png`]);
    await inVault(async()=>{document.body.classList.remove('theme-light');document.body.classList.add('theme-dark');await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));},[],vault);
    await execute('obsidian',[`vault=${path.basename(vault)}`,'dev:screenshot',`path=${output}/dark.png`]);
    await inVault(async app=>{
      document.body.classList.remove('theme-dark');document.body.classList.add('theme-light');
      const leaf=app.workspace.activeLeaf;const toggle=leaf.view.containerEl.querySelector('.readacross-toolbar [role="switch"]');
      toggle.focus();toggle.click();
      if(toggle.getAttribute('aria-checked')!=='false'||app.plugins.plugins.readacross.visible(leaf.view.file.path))throw new Error('截图前真实点击开关未关闭');
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    },[],vault);
    await execute('obsidian',[`vault=${path.basename(vault)}`,'dev:screenshot',`path=${output}/light-off.png`]);
    await inVault(app=>{
      const leaf=app.workspace.activeLeaf;const toggle=leaf.view.containerEl.querySelector('.readacross-toolbar [role="switch"]');toggle.click();
      if(toggle.getAttribute('aria-checked')!=='true'||!app.plugins.plugins.readacross.visible(leaf.view.file.path))throw new Error('截图后真实点击开关未恢复');
    },[],vault);
    console.log('Screenshots: '+output);
  }finally{
    await inVault(()=>{const state=globalThis.__readacrossPresentation;if(state){state.style.remove();state.el.classList.remove('readacross-qa-view');document.body.classList.toggle('theme-dark',state.dark);document.body.classList.toggle('theme-light',state.light);delete globalThis.__readacrossPresentation;}},[],vault);
  }
}
