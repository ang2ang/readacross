import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inVault } from './cli.mjs';
const index=process.argv.indexOf('--vault');
if(index<0||!process.argv[index+1])throw new Error('请通过 --vault 指定测试库。');
const vault=path.resolve(process.argv[index+1]);
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const records=[];
const server=createServer(async(request,response)=>{
  response.setHeader('Content-Type','application/json');
  if(request.method==='GET'){response.end(JSON.stringify(records));return;}
  let body='';for await(const chunk of request)body+=chunk;
  const data=JSON.parse(body);records.push({model:data.model,text:data.messages.at(-1).content});
  await new Promise(resolve=>setTimeout(resolve,200));
  response.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:data.messages.at(-1).content}}]}));
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const endpoint=`http://127.0.0.1:${server.address().port}/v1`;
try{
  const result=await inVault(async(root,endpoint,app)=>{
    const plugin=app.plugins.plugins.readacross;const fs=require('fs');const path=require('path');
    const previous=JSON.parse(JSON.stringify(plugin.data.settings));
    const settings={...previous,baseUrl:endpoint,model:'readacross-audit',targetLanguage:'简体中文',secretId:'readacross-audit-unused-'+Date.now(),tokenizer:'estimate'};
    const checks=[];const check=(value,label)=>{if(!value)throw new Error(label);checks.push(label);};
    const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    const until=async fn=>{const end=Date.now()+15000;while(Date.now()<end){if(await fn())return;await delay(50);}throw new Error('等待测试操作超时');};
    const requests=()=>new Promise((resolve,reject)=>require('http').get(endpoint.replace(/\/v1$/,'/records'),response=>{let body='';response.on('data',chunk=>body+=chunk);response.on('end',()=>resolve(JSON.parse(body)));}).on('error',reject));
    const folder='ReadAcross-Test/Audit-'+new Date().toISOString().replace(/[:.]/g,'-');
    await app.vault.createFolder('ReadAcross-Test').catch(()=>{});await app.vault.createFolder(folder);
    const leaves=[];
    try{
      plugin.data.settings=settings;
      const snapshot=await app.vault.create(folder+'/设置快照.md','A stable configuration snapshot.');
      const mutate=plugin.mutate;let changed=false;
      plugin.mutate=async function(file,...args){const value=await mutate.call(this,file,...args);if(file===snapshot&&!changed){changed=true;this.data.settings={...settings,model:'changed-during-prepare',targetLanguage:'日本語'};}return value;};
      try{await plugin.translateFile(snapshot);}finally{plugin.mutate=mutate;plugin.data.settings=settings;}
      const snapshotText=await app.vault.read(snapshot);const meta=JSON.parse(snapshotText.match(/<!-- readacross:translation (.*?) -->/)[1]);
      check((await requests()).at(-1).model===settings.model&&meta.model===settings.model&&meta.language===settings.targetLanguage,'请求与保存元数据共用同一设置快照');
      check(snapshotText.includes('> [!readacross]\n')&&!snapshotText.includes('> [!readacross] 译文'),'新保存译文省去逐段重复标题');

      const queued=await app.vault.create(folder+'/停止写入.md','Queued write source.');
      const count=(await requests()).length;const work=plugin.translateFile(queued);
      await until(async()=>(await requests()).length>count);
      let release;const barrier=new Promise(resolve=>{release=resolve;});plugin.writes.set(queued.path,barrier);
      try{await until(()=>plugin.writes.get(queued.path)!==barrier);plugin.controlTask(queued.path,'stop');}finally{release();}
      await work;
      check(!(await app.vault.read(queued)).includes('> [!readacross]')&&plugin.data.tasks[queued.path].status==='stopped','停止后排队中的迟到译文不会写入');

      const unsaved=await app.vault.create(folder+'/保存失败.md','A readable result survives a disk save failure.');
      const leaf=app.workspace.getLeaf('tab');leaves.push(leaf);await leaf.openFile(unsaved,{state:{mode:'source',source:false}});await app.workspace.revealLeaf(leaf);
      const save=leaf.view.save;
      leaf.view.save=async function(){if(this.editor.getValue().includes('> [!readacross]'))throw new Error('模拟磁盘保存失败');return save.call(this);};
      try{await plugin.translateFile(unsaved);}finally{leaf.view.save=save;}
      check(plugin.data.tasks[unsaved.path].status==='failed'&&plugin.data.tasks[unsaved.path].saved===0&&leaf.view.editor.getValue().includes('> [!readacross]'),'保存失败保持可读译文并标为失败');
      const beforeRetry=(await requests()).length;await plugin.translateFile(unsaved);
      check((await requests()).length===beforeRetry&&(await app.vault.read(unsaved)).includes('> [!readacross]')&&plugin.data.tasks[unsaved.path].status==='complete','恢复保存会落盘并清除失败状态，不重复调用模型');

      const bytes=fs.readFileSync(path.join(root,'../web/tests/fixtures/reading.pdf'));
      const pdf=await app.vault.createBinary(folder+'/指定页恢复.pdf',bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength));
      await plugin.translateFile(pdf,{page:2});
      plugin.data.tasks[pdf.path].status='interrupted';await plugin.persist();
      const persisted=(await plugin.loadData()).tasks[pdf.path];
      check(JSON.stringify(persisted.attachment.pages)==='[2]'&&!!persisted.attachment.fingerprint,'指定页任务保存页码、OCR 选项与附件指纹');
      const beforeResume=(await requests()).length;await plugin.resumeTask(pdf.path);
      const companion=await app.vault.read(app.vault.getFileByPath(plugin.data.attachments[pdf.path].note));
      check((await requests()).length===beforeResume&&JSON.stringify(plugin.data.tasks[pdf.path].attachment.pages)==='[2]'&&!companion.includes('"page":1'),'继续指定页任务不会扩展到整份 PDF，也不重复请求');
      const hostBefore=await app.vault.read(unsaved);const linkRequests=(await requests()).length;
      const companionFile=app.vault.getFileByPath(plugin.data.attachments[pdf.path].note);await plugin.insertAttachmentLink(companionFile);
      const hostAfter=await app.vault.read(unsaved);
      check(hostAfter.startsWith(hostBefore)&&hostAfter.includes('附件双语笔记')&&(await requests()).length===linkRequests,'只有主动插入才追加附件译文链接，保留正文且不请求模型');
      for(const pane of app.workspace.getLeavesOfType('readacross-translation'))pane.detach();
      check((await app.vault.read(companionFile))===companion,'收起附件侧栏后已保存内容保持完整');
      const original=await app.vault.readBinary(pdf);const changedPdf=new Uint8Array(original.byteLength+1);changedPdf.set(new Uint8Array(original));changedPdf[changedPdf.length-1]=10;
      try{await app.vault.modifyBinary(pdf,changedPdf.buffer);const before=(await requests()).length;const note=plugin.data.attachments[pdf.path].note;await plugin.resumeTask(pdf.path);check((await requests()).length===before&&plugin.data.attachments[pdf.path].note===note,'附件变化后继续任务先拦截旧页码范围');}finally{await app.vault.modifyBinary(pdf,original);}

      const imageBytes=fs.readFileSync(path.join(root,'../web/tests/fixtures/ocr.png'));
      const image=await app.vault.createBinary(folder+'/ocr.png',imageBytes.buffer.slice(imageBytes.byteOffset,imageBytes.byteOffset+imageBytes.byteLength));
      const bitmap=new Image();bitmap.src=app.vault.getResourcePath(image);await bitmap.decode();
      const canvas=document.createElement('canvas');canvas.width=bitmap.naturalWidth;canvas.height=bitmap.naturalHeight;canvas.getContext('2d').drawImage(bitmap,0,0);
      for(const [extension,mime] of [['jpg','image/jpeg'],['webp','image/webp']]){
        const encoded=canvas.toDataURL(mime,.95);check(encoded.startsWith('data:'+mime),'生成真实 '+extension+' 格式样例');
        const data=Buffer.from(encoded.split(',')[1],'base64');const file=await app.vault.createBinary(folder+'/ocr.'+extension,data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength));
        await plugin.translateFile(file);check(plugin.data.tasks[file.path].saved===1&&plugin.data.tasks[file.path].failed===0,extension+' 真实本地 OCR 与翻译保存通过');
      }
      canvas.width=0;canvas.height=0;
      const forced=await app.vault.createBinary(folder+'/强制OCR.pdf',original);await plugin.translateFile(forced,{page:2,forceOcr:true});
      check(plugin.data.tasks[forced.path].saved===1&&plugin.data.tasks[forced.path].attachment.forceOcr,'文字型 PDF 的强制 OCR 操作通过');

      const base=app.vault.adapter.getBasePath();const bad=folder+'/OCR-Failure/lang';fs.mkdirSync(path.join(base,bad),{recursive:true});
      for(const lang of ['eng','chi_sim','chi_tra'])fs.writeFileSync(path.join(base,bad,lang+'.traineddata.gz'),Buffer.from([1,2,3]));
      const service=new plugin.ocr.constructor(app,plugin.manifest.dir,()=>{});const asset=service.asset.bind(service);
      service.asset=function(name){return name==='ocr/lang'?app.vault.adapter.getResourcePath(bad):asset(name);};
      try{
        let error;try{await Promise.race([service.recognize(app.vault.getResourcePath(image)),new Promise((_,reject)=>setTimeout(()=>reject(new Error('初始化未返回')),15000))]);}catch(issue){error=issue;}
        check(!!error&&String(error).includes('加载失败'),'真实 OCR 语言加载失败明确返回，不永久等待');
        service.asset=asset;const recovered=await service.recognize(app.vault.getResourcePath(image));
        check(recovered.text.length>10,'真实 OCR 初始化失败后可以重新加载并识别');
      }finally{await service.dispose();}
      return {ok:true,folder,checks};
    }finally{
      plugin.data.settings=previous;
      for(const key of Object.keys(plugin.data.tasks))if(key.startsWith(folder+'/')&&!plugin.runners.has(key))delete plugin.data.tasks[key];
      await plugin.persist();plugin.refreshViews();for(const leaf of leaves){await leaf.view.save();leaf.detach();}
    }
  },[root,endpoint],vault,300000);
  console.log(JSON.stringify({...result,modelRequests:records.length},null,2));
}finally{server.close();}
