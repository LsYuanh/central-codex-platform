// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Only the isolated Tauri parent can stop the task and revoke a saved grant.
// The disposable WinForms fixture approves its own foreground window only.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {startComputerFixture,until} from '../support/v1-computer-window.mjs';
import {startV1Workbench} from '../support/v1-workbench.mjs';

const fixture=await startComputerFixture({deferFocus:true});
const {cmd,qa}=fixture;
const en=process.argv.includes('--en');
let desktop;
try{
  desktop=await startV1Workbench({native:true,language:en?'en':'zh-CN',
    env:{YUANZHOU_COMPUTER_QA_PID:String(qa.pid)}});
  const {page,output,call,calls,openPanel,desktopPid}=desktop;
  await cmd('desktop:'+desktopPid);
  await openPanel('computer');
  const app='yuanwindowfixture.exe';
  const panel=page.locator('.computer-panel');
  const requesting=async turn=>{
    const model=(action,params)=>call('computer',action,params,{override:{__computerTurn:turn}});
    const {sessionId}=await model('useApp',{app,confirmed:true,language:en?'en':'zh-CN'});
    const state=()=>model('heartbeat',{sessionId});
    await until(state,r=>r.phase==='confirming','authorization prompt');
    await until(()=>cmd('description'),v=>v.includes(en?'central model':'中央模型')&&v.includes(en?'across chats':'跨对话'),'app grant scope');
    await panel.locator('[data-phase="confirming"]').waitFor({timeout:4500});
    await panel.getByText(app,{exact:true}).waitFor();
    return state;
  };
  const first=await requesting('first');
  await page.screenshot({path:join(output,'computer-active.png')});
  await panel.getByRole('button',{name:en?'Stop computer use':'结束电脑操作'}).click();
  await until(()=>cmd('strip'),v=>v==='False','stop through the desktop pipe');
  assert.equal((await first()).phase,'stopped');
  await panel.locator('[data-phase="stopped"]').waitFor();
  const second=await requesting('second');
  await cmd('focus');
  if(await cmd('focused')!=='True'){
    console.log('Waiting for foreground on the disposable YuanZhou QA synthetic window.');
    await until(async()=>{await second();return cmd('focused');},v=>v==='True','disposable foreground',50000);
  }
  await cmd('always');
  await until(second,r=>r.phase==='active','grant saved');
  await panel.getByRole('button',{name:en?'App permissions':'管理应用授权'}).click();
  const settings=page.locator('.computer-settings');
  await settings.locator('.computer-grant').getByText(app,{exact:true}).waitFor();
  await page.screenshot({path:join(output,'computer-allowed.png')});
  await settings.getByRole('button',{name:(en?'Revoke ':'撤销 ')+app}).click();
  await settings.getByRole('status').waitFor();
  assert.equal(await settings.locator('.computer-grant').count(),0);
  await until(()=>cmd('strip'),v=>v==='False','withdrawal stopped native collaboration');
  assert(!calls.some(c=>['revoke','permissions','activity','stopTask'].includes(c.action)));
  assert.deepEqual(desktop.errors,[]);
  console.log('Passed real Tauri task status, local stop, saved permission and revoke',en?'en':'zh',output);
}finally{
  try{await desktop?.close();}finally{await fixture.close();}
}
