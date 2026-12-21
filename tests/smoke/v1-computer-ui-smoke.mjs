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
  assert.deepEqual(errors,[]);
  console.log('Passed picker, heartbeat, user pause/stop and release on close',en?'en':'zh',workbench.native?'Tauri':'Edge',output);
}finally{await workbench.close();}
