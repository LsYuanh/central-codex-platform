// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startV1Workbench } from '../support/v1-workbench.mjs';

const english=process.argv.includes('--en');
const names=(zh,en)=>english?en:zh;
const fixture=await startV1Workbench({language:english?'en':'zh-CN'});
const {page,root,output,call,calls,errors}=fixture;
const panel=page.locator('.terminal-panel');
const button=name=>panel.getByRole('button',{name,exact:true});
const ready=panel.locator('[data-terminal-phase="ready"]');
const readonly=panel.locator('[data-terminal-phase="readonly"]');
const getSessions=async()=>(await call('terminal','list')).sessions;
const until=async(fn,reason)=>{
  for(let i=0;i<150;i++){const result=await fn();if(result)return result;await delay(90);}
  throw Error('Missing '+reason);
};
const bytes=async sessionId=>Buffer.from((await call('terminal','read',{sessionId})).dataBase64,'base64');
const marker=(id,value)=>until(async()=>(await bytes(id)).toString().includes(value),value);
const confirm=async()=>button(names('确认','Confirm')).click();
const typeLine=async text=>{
  await ready.click();
  await page.keyboard.insertText(text);
  await page.keyboard.press('Enter');
};
try {
  await fixture.openPanel('terminal');
  const script=process.platform==='win32'
    ? "Write-Host READ_ONE; $a=[Console]::ReadLine(); Write-Host ('FIRST-'+$a); $b=[Console]::ReadLine(); Write-Host ('SECOND-'+$b); exit 9"
    : 'echo READ_ONE; read -r a; echo FIRST-$a; read -r b; echo SECOND-$b; exit 9';
  await panel.locator('.terminal-launch textarea').fill(script);
  await button(names('运行命令','Run command')).click();
  assert.equal((await getSessions()).length,0,'command launched before confirmation');
  await confirm();
  await ready.waitFor();
  const initial=(await getSessions())[0];
  const {sessionId:id}=initial;
  await marker(id,'READ_ONE');
  await typeLine('远舟');
  await marker(id,'FIRST-远舟');
  const before=(await getSessions())[0];
  await until(async()=>Number(await ready.getAttribute('data-terminal-offset'))>=before.totalBytes,'xterm output drain');
  await page.screenshot({path:join(output,'terminal-running.png')});
  assert(before.cols!==100 || before.rows!==30,'fit addon did not resize actual PTY');
  const writes=calls.filter(entry=>entry.action==='write').length;
  await fixture.disconnectUI();
  await ready.waitFor();
  assert.equal((await getSessions()).length,1);
  assert.equal(calls.filter(entry=>entry.action==='write').length,writes,'reattach replayed input');
  await typeLine('中文');
  await marker(id,'SECOND-中文');
  await readonly.waitFor();
  await panel.getByText(names('退出码 9','Exit 9'),{exact:true}).waitFor();
  await button(names('导出原始日志','Export raw log')).click();
  await panel.getByRole('textbox',{name:names('保存日志路径','Log file path')}).fill('screen.raw');
  await confirm();
  await panel.getByText(new RegExp(names('已保存原始日志','Saved raw log'))).waitFor();
  assert.deepEqual(await readFile(join(root,'screen.raw')),await bytes(id));
  await button(names('新建终端','New terminal')).click();
  await button(names('启动交互终端','Start shell')).click();
  await ready.waitFor();
  const live=(await getSessions()).find(s=>s.running);
  assert(live && live.kind==='shell');
  await page.locator('[data-feature="overview"]').click();
  assert((await getSessions()).some(s=>s.sessionId===live.sessionId && s.running));
  await fixture.openPanel('terminal');
  await ready.waitFor();
  if (!fixture.native) {
    await page.setViewportSize({width:680,height:610});
    await until(async()=>{const current=(await getSessions()).find(s=>s.running);return current && current.cols!==before.cols;},'resized narrow PTY');
    await page.screenshot({path:join(output,'terminal-narrow.png')});
    assert(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth+2));
  }
  await fixture.disconnectAgent();
  await readonly.waitFor();
  const record=(await getSessions()).find(s=>s.sessionId===live.sessionId);
  assert.equal(record.status,'terminated');
  assert.equal(record.treeClosed,true);
  assert.equal(calls.filter(entry=>entry.action==='open').length,2);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,native:fixture.native,english,output,cols:before.cols,rows:before.rows,checks:['xterm','Chinese','reattach','resize','exit 9','export','background','disconnect']}));
} catch (error) {
  await page.screenshot({path:join(output,'terminal-failure.png')}).catch(()=>{});
  console.error(JSON.stringify({output,errors,last:calls.slice(-8),state:await panel.innerText({timeout:800}).catch(()=>null)}));
  throw error;
} finally { await fixture.close(); }
