import { inVault } from './cli.mjs';
import path from 'node:path';
const index=process.argv.indexOf('--vault');
if(index<0||!process.argv[index+1])throw new Error('请通过 --vault 指定测试库。');
const vault=path.resolve(process.argv[index+1]);
console.log(JSON.stringify(await inVault(async app=>{
  const plugin=app.plugins.plugins.readacross;
  const source=app.vault.getFiles().filter(file=>file.path.startsWith('ReadAcross-Test/')&&file.name==='renamed.pdf'&&plugin.data.attachments[file.path]).sort((a,b)=>a.path.localeCompare(b.path)).at(-1);
  if(!source)throw new Error('请先运行附件冒烟测试。');
  const record={...plugin.data.attachments[source.path]};const original=await app.vault.readBinary(source);
  const note=app.vault.getFileByPath(record.note);const text=await app.vault.read(note);
  const suffix=new TextEncoder().encode('\n% ReadAcross version test '+Date.now()+'\n');
  const changed=new Uint8Array(original.byteLength+suffix.length);changed.set(new Uint8Array(original));changed.set(suffix,original.byteLength);
  const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',changed))].map(value=>value.toString(16).padStart(2,'0')).join('');
  const checks=[];const check=(value,label)=>{if(!value)throw new Error(label);checks.push(label);};
  try{
    await app.vault.modifyBinary(source,changed.buffer);await plugin.viewAttachment(source);
    const sidebar=app.workspace.getLeavesOfType('readacross-translation')[0];
    check(sidebar.view.contentEl.querySelector('.readacross-source-warning')?.textContent.includes('历史译文'),'附件内容变化时提示历史译文和页码校验');
    const version=await plugin.companion(source,hash);
    check(version.note.path!==note.path&&(await app.vault.read(note))===text,'新二进制版本不覆盖历史笔记');
    const testRoot=source.parent.path+'/版本测试-'+Date.now();await app.vault.createFolder(testRoot);
    const folder=testRoot+'/移动前';await app.vault.createFolder(folder);
    const copy=await app.vault.createBinary(folder+'/conflict.pdf',original);
    const collision=await app.vault.create(copy.path+'.readacross.md','Non-plugin note: preserve me.');
    const result=await plugin.companion(copy,record.fingerprint);
    check(result.note.path!==collision.path&&result.note.name.endsWith('-'+result.id.slice(0,8)+'.md')&&(await app.vault.read(collision))==='Non-plugin note: preserve me.','同名非插件笔记保持完整，以来源 ID 区分');
    await app.vault.rename(app.vault.getFolderByPath(folder),testRoot+'/移动后');
    let valid=false;const deadline=Date.now()+10000;
    while(Date.now()<deadline){const moved=plugin.data.attachments[copy.path];const note=moved&&app.vault.getFileByPath(moved.note);if(note&&moved.note.includes('/移动后/')&&(await app.vault.read(note)).includes('移动后/conflict.pdf')){valid=true;break;}await new Promise(resolve=>setTimeout(resolve,100));}
    check(valid,'整个文件夹移动后维护来源和关联笔记');
  }finally{
    await app.vault.modifyBinary(source,original);plugin.data.attachments[source.path]=record;await plugin.persist();await plugin.viewAttachment(source);
  }
  return {ok:true,path:source.path,checks};
},[],vault),null,2));
