// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// This test only opens and stops the local picker. It cannot select a window.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { startV1Workbench } from '../support/v1-workbench.mjs';

if (process.platform!=='win32') throw Error('A Windows Agent is required');
const en=process.argv.includes('--en');
const workbench=await startV1Workbench({
  language:en?'en':'zh-CN',env:{YUANZHOU_COMPUTER_QA_PID:'0'}
});
const {page,call,calls,errors,output,openPanel}=workbench;
const panel=page.locator('.computer-panel');
const phase=value=>panel.locator('[data-phase="'+value+'"]').waitFor();
const status=()=>call('computer','status',{});
const button=name=>panel.getByRole('button',{name,exact:true});
try {
  await openPanel('computer');
  await phase('stopped');
  const editor=page.locator('[contenteditable=true]').first();
  await editor.fill('draft preserved');
  await page.screenshot({path:join(output,'computer-task.png')});
  await button(en?'Start in chat':'在对话中发起').click();
  await panel.waitFor({state:'hidden'});
  assert.equal(await editor.innerText(),(en?'@Computer ':'@电脑 ')+'draft preserved');
  assert.equal(calls.filter(q=>q.action==='useApp'||q.action==='start').length,0);
  await openPanel('computer');
  await phase('stopped');
  assert.equal((await status()).phase,'stopped');
  const begin=button(en?'Open local window picker':'打开本机选择浮窗');
  await panel.getByRole('checkbox').check();
  await begin.click();
  await phase('selecting');
  await delay(1400);
  assert(calls.some(op=>op.family==='computer'&&op.action==='heartbeat'));
  assert.equal((await status()).phase,'selecting');
  assert.equal(await panel.locator('img').count(),0);
  await page.screenshot({path:join(output,'computer-picker.png')});
  await button(en?'Pause':'暂停协作').click();
  await phase('paused');
  assert.equal((await status()).phase,'paused');
  await button(en?'Stop sharing':'结束协作').click();
  await phase('stopped');
  assert.equal((await status()).phase,'stopped');

  await begin.click();
  await phase('selecting');
  await page.getByTestId('workbench-toggle').click();
  await panel.waitFor({state:'hidden'});
  for(let i=0;i<25&&(await status()).phase!=='stopped';i++)await delay(80);
  assert.equal((await status()).phase,'stopped','Closing the panel must release its lease');
  await page.locator('.sidebar-primary-action').click();
  await openPanel('computer');
  await button(en?'Start in chat':'在对话中发起').waitFor();
  assert.equal(await begin.count(),0,'Manual sharing requires an existing thread');
  await page.screenshot({path:join(output,'computer-new.png')});
  await button(en?'Start in chat':'在对话中发起').click();
  assert((await editor.innerText()).startsWith(en?'@Computer':'@电脑'));
  await editor.fill(en?'@Computer':'@电脑');
  await openPanel('computer');
  await button(en?'Start in chat':'在对话中发起').click();
  assert.equal(await editor.innerText(),en?'@Computer':'@电脑','Do not duplicate the app mention');
  await page.locator('.send-button').click();
  await page.getByText(en?'Add the app name and what you want to do.':'请补充要使用的应用和具体任务。',{exact:true}).waitFor();
  assert.equal(await editor.innerText(),en?'@Computer':'@电脑','Keep the incomplete request editable');
  if(workbench.native){
    await openPanel('computer');
    await button(en?'App permissions':'管理应用授权').click();
    const settings=page.locator('.computer-settings');
    await settings.locator('.computer-grants[aria-busy=false]').waitFor();
    assert.equal(await settings.getByRole('alert').count(),0);
    assert.equal(await settings.locator('.computer-grant').count(),0);
    await settings.getByRole('button',{name:en?'Refresh':'刷新'}).click();
    await settings.locator('.computer-grants[aria-busy=false]').waitFor();
    await page.screenshot({path:join(output,'computer-grants.png')});
    assert(!calls.some(q=>q.action==='permissions'||q.action==='revoke'));
  }
  assert.deepEqual(errors,[]);
  console.log('Passed picker, heartbeat, user pause/stop and release on close',en?'en':'zh',workbench.native?'Tauri':'Edge',output);
}finally{await workbench.close();}
