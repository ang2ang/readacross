import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const vault=await fs.mkdtemp(path.join(tmpdir(),'readacross-install-'));
const target=path.join(vault,'.obsidian/plugins/readacross');const enabled=path.join(vault,'.obsidian/community-plugins.json');
const run=(...args)=>spawnSync(process.execPath,[path.join(root,'scripts/install.mjs'),'--vault',vault,...args],{encoding:'utf8'});
const checks=[];
try{
  await fs.mkdir(target,{recursive:true});
  await fs.writeFile(path.join(target,'manifest.json'),JSON.stringify({id:'readacross',version:'original-test-version'}));
  await fs.writeFile(path.join(target,'main.js'),'original plugin');await fs.writeFile(path.join(target,'data.json'),'original settings');
  await fs.writeFile(enabled,JSON.stringify(['other-plugin','readacross']));
  const installed=run();assert.equal(installed.status,0,installed.stderr);const result=JSON.parse(installed.stdout);
  assert.equal(result.vault,vault);assert.equal(await fs.readFile(path.join(target,'data.json'),'utf8'),'original settings');checks.push('安装保留已有插件设置');
  assert.deepEqual(JSON.parse(await fs.readFile(enabled,'utf8')),['other-plugin','readacross']);checks.push('安装保留其他插件启用项');
  await fs.access(path.join(target,'ocr/worker.min.js'));assert.ok((await fs.readdir(path.join(target,'ocr/core'))).some(name=>name.endsWith('-lstm.wasm.js')));checks.push('安装包含 worker 与 WASM');
  assert.equal(await fs.readFile(path.join(result.backup,'plugin/main.js'),'utf8'),'original plugin');checks.push('完整备份原插件');
  await fs.writeFile(enabled,JSON.stringify(['other-plugin','newly-enabled-plugin','readacross']));
  const rolledBack=run('--rollback','--backup',result.backup);assert.equal(rolledBack.status,0,rolledBack.stderr);
  assert.equal(await fs.readFile(path.join(target,'main.js'),'utf8'),'original plugin');assert.equal(await fs.readFile(path.join(target,'data.json'),'utf8'),'original settings');checks.push('回滚恢复原插件和设置');
  assert.deepEqual(JSON.parse(await fs.readFile(enabled,'utf8')),['other-plugin','newly-enabled-plugin','readacross']);checks.push('回滚保留期间新增的其他插件启用项');
  await fs.writeFile(path.join(target,'manifest.json'),JSON.stringify({id:'another-plugin'}));const collision=run();assert.notEqual(collision.status,0);assert.equal(await fs.readFile(path.join(target,'main.js'),'utf8'),'original plugin');checks.push('同名其他插件目录拒绝覆盖');
  console.log(JSON.stringify({ok:true,checks},null,2));
}finally{await fs.rm(vault,{recursive:true,force:true});}
