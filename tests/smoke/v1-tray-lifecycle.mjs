// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Windows-only test of a dedicated Tauri identifier, a real client and a loopback gateway.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {startV1Desktop} from '../support/v1-desktop.mjs';
import {startV1Tls} from '../support/v1-tls.mjs';

assert.equal(process.platform,'win32');
const fixture=await startV1Tls();
let desktop;
function act(action){
  assert.equal(desktop.qaProcess.exitCode,null);
  const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-File',resolve('tests/support/v1-tray-qa.ps1'),
    '-OwnerPid',String(desktop.qaProcess.pid),'-Action',action],{windowsHide:true,timeout:20000,encoding:'utf8'});
  assert.equal(run.status,0,run.error?.message || run.stderr || 'QA driver failed');
  if(action==='snapshot')return JSON.parse(run.stdout.trim());
}
async function health(count){
  for(let i=0;i<120;i++){
    const result=await fixture.request('/healthz');
    if(result.devices===count)return;
    await delay(100);
  }
  throw new Error('Unexpected connected device count, expected '+count);
}
function alive(pid){
  try {process.kill(pid,0);return true;}catch(error){if(error.code==='ESRCH')return false;throw error;}
}
let agent,main;
async function verify(stage,visible) {
  const frame=act('snapshot');
  main??=frame.hwnd;
  assert.equal(frame.hwnd,main,'Original window handle retained');
  assert.equal(frame.visible,visible,stage);
  assert.equal(frame.agents.length,1,stage);
  agent??=frame.agents[0];
  assert.equal(frame.agents[0],agent,stage);
  await health(1);
  console.log(stage,'client=1 agent=1 devices=1',visible?'visible':'hidden');
}
try{
  await health(0);
  desktop=await startV1Desktop({port:fixture.port,pairing:await fixture.pairing(),output:fixture.root,native:true,language:'en'});
  await verify('paired',true);
  act('hide');
  await verify('close to tray',false);
  desktop.launchCheck();
  await verify('second launch',true);
  act('hide');
  await verify('second close',false);
  act('restore');
  await verify('tray click',true);
  act('exit');
  for(let i=0;i<160 && (desktop.qaProcess.exitCode===null || alive(agent));i++)await delay(100);
  assert.equal(desktop.qaProcess.exitCode,0,'Tray exit did not close the original QA client');
  assert.equal(alive(agent),false,'Agent was not reclaimed');
  await health(0);
  console.log('tray exit client=0 agent=0 devices=0');
} finally {
  await desktop?.close();
  await fixture.close();
}
