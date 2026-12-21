// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Windows-only, isolated WinForms application and loopback Agent. The fixture
// can act only on its own controls and its paired Agent's native consent strip.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { startV1Agent } from '../support/v1-agent.mjs';

assert.equal(process.platform,'win32','Requires a Windows interactive desktop');
const output=await mkdtemp(resolve('target','v1-computer-'));
const framework=join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319');
const exe=join(output,'YuanWindowFixture.exe');
execFileSync(join(framework,'csc.exe'),[
  '/nologo','/target:winexe','/out:'+exe,'/reference:System.Windows.Forms.dll','/reference:System.Drawing.dll','/reference:Accessibility.dll',
  ...['UIAutomationClient','UIAutomationTypes','WindowsBase'].map(name=>'/reference:'+join(framework,'WPF',name+'.dll')),
  resolve('tests/smoke/v1-computer-fixture.cs'),
],{windowsHide:true,stdio:'inherit'});
const qa=spawn(exe,['0'],{windowsHide:false,stdio:['pipe','pipe','inherit']});
const lines=createInterface({input:qa.stdout})[Symbol.asyncIterator]();
let agent,sessionId;
const call=async(action,params={},options)=>{
  // Keep the caller's stack on failures. Never put the window title, input
  // text, control descriptions or captured image in regression diagnostics.
  try{return await agent.call('computer',action,params,options);}
  catch(error){throw Object.assign(Error(action+' '+error.message),{code:error.code});}
};
async function cmd(name) {
  if(name)qa.stdin.write(name+'\n');
  let timer;
  try {
    const {done,value}=await Promise.race([lines.next(),new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('Fixture timeout '+(name??'startup'))),7000);
    })]);
    assert(!done,'Fixture unexpectedly stopped');
    if(value.startsWith('ERROR'))throw Error(value);
    return value;
  } finally {clearTimeout(timer);}
}
async function until(get,accept,label,timeout=7000) {
  const end=Date.now()+timeout;
  let last;
  do {
    last=await get();
    if(accept(last))return last;
    await delay(80);
  }while(Date.now()<end);
  throw Error(label+' failed. Last result '+JSON.stringify(last, (k,v)=>k==='capture'?'<private image>':v));
}
const heartbeat=()=>call('heartbeat',{sessionId});
function phase(expected) {
  const began=Date.now();
  return until(heartbeat,view=>{
    if(view.phase==='paused' && expected!=='paused' && Date.now()-began>300)throw Error('Auto-paused during '+expected+' '+view.reason);
    return view.phase===expected;
  },expected);
}
const fixture=(name,val)=>until(()=>cmd(name),v=>v===val,name);
const strip=active=>fixture('strip',active?'True':'False');
async function start(capture=false) {
  const result=await call('start',{confirmed:true,language:'en',capture});
  assert.equal(result.phase,'selecting');
  assert(!result.target);
  sessionId=result.sessionId;
  await strip(true);
}
async function focus() {
  assert.equal(await cmd('focus'),'ok');
  await fixture('focused','True');
}
async function allow(capture=false) {
  await focus();
  assert.equal(await cmd('accept'),'ok');
  const selecting=await phase('confirming');
  assert(!selecting.target&&!selecting.capture&&!selecting.controls);
  await until(()=>cmd('description'),value=>value.includes(capture?'one screenshot':'control labels'),'local grant');
  await cmd('accept');
  const view=await phase('active');
  assert.equal(view.target.pid,qa.pid);
  assert.equal(view.target.application,'YuanWindowFixture.exe');
  assert(view.version);
  assert(!JSON.stringify(view.controls).includes('sample'),'Field values must stay on the device');
  assert.equal(Boolean(view.capture),capture);
  if(capture)checkImage(view);
  return view;
}
function checkImage({target,capture}) {
  assert.equal(capture.mime,'image/png');
  const bytes=Buffer.from(capture.data,'base64');
  assert(bytes.length>1000);
  assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.equal(capture.pixelWidth,target.rect[2]-target.rect[0]);
  assert.equal(capture.pixelHeight,target.rect[3]-target.rect[1]);
  assert.equal(bytes.readUInt32BE(16),capture.width);
  assert.equal(bytes.readUInt32BE(20),capture.height);
}
function parameters(view,name,action) {
  const control=view.controls.find(c=>c.name===name && c.actions.includes(action));
  assert(control,'Expected '+action+' on '+name+' in '+JSON.stringify(view.controls));
  return {sessionId,version:view.version,controlId:control.id,confirmed:true};
}
function request(action,params,options) {
  return call(action,params,options).then(value=>({value}),error=>({error}));
}
async function approved(action,params,label,before) {
  const result=request(action,params);
  await phase('approval');
  await until(()=>cmd('description'),value=>value.includes(label),'specific authorization');
  await before?.();
  await cmd('accept');
  const {value,error}=await result;
  if(error)throw Error(action+' returned '+error.message+' after '+(await heartbeat()).reason);
  return value;
}

try {
  assert.equal(await cmd(),'ready');
  assert.equal(await cmd('pid'),String(qa.pid));
  assert.equal(await cmd('protected'),'no','Fixture must be an ordinary non-privileged process');
  if(await cmd('focused')!=='True') {
    console.log('Waiting for foreground on the disposable YuanZhou QA synthetic window.');
    await until(()=>cmd('focused'),result=>result==='True','QA foreground',45000);
  }
  agent=await startV1Agent({env:{YUANZHOU_COMPUTER_QA_PID:String(qa.pid)}});
  await cmd('bind:'+agent.pid);
  await assert.rejects(call('start'),/CONFIRMATION_REQUIRED/);
  await start(true);
  assert.equal((await call('status',{}, {threadId:'other-thread'})).phase,'stopped');
  await assert.rejects(call('heartbeat',{sessionId:'old'}),/SESSION_CHANGED/);
  await assert.rejects(call('start',{confirmed:true}),/COMPUTER_BUSY/);
  let view=await allow(true);
  assert(!(await heartbeat()).capture,'A capture must be delivered at most once');
  assert(!(await call('status')).capture);
  const previous=view.version;
  view=await call('observe',{sessionId,version:view.version});
  assert.notEqual(view.version,previous);
  assert(!view.capture);
  await assert.rejects(call('observe',{sessionId,version:previous}),/STALE_VIEW/);
  await assert.rejects(call('screenshot',{sessionId,version:view.version}),/CONFIRMATION_REQUIRED/);
  view=await approved('screenshot',{sessionId,version:view.version,confirmed:true},'one picture');
  checkImage(view);
  assert(!(await heartbeat()).capture);
  const invoke=parameters(view,'Advance counter','invoke');
  await assert.rejects(call('invoke',{...invoke,controlId:'wrong'}),/STALE_VIEW/);
  await assert.rejects(call('invoke',{...invoke,confirmed:false}),/CONFIRMATION_REQUIRED/);
  await assert.rejects(call('invoke',invoke,{threadId:'other-thread'}),/STOPPED/);
  const changed=await approved('invoke',invoke,'Advance counter',async()=>assert.equal(await cmd('counter'),'0'));
  assert(changed.applied && changed.phase==='paused');
  await fixture('counter','1');
  await assert.rejects(call('invoke',invoke),/STALE_VIEW/);
  await cmd('stop');
  await strip(false);
  assert.equal((await call('status')).phase,'stopped');
  console.log('Passed local selection, capture, ownership, version and single approval');

  await start();
  view=await allow();
  const toggle=parameters(view,'Toggle fixture','toggle');
  assert((await approved('toggle',toggle,'Toggle fixture')).applied);
  await fixture('state','True|sample');
  view=await allow();
  const edit=parameters(view,'Example text','setValue');
  for(const value of ['password','line\nbreak','x'.repeat(61)]) {
    await assert.rejects(call('setValue',{...edit,value}),/MANUAL_ENTRY/);
  }
  assert((await approved('setValue',{...edit,value:'updated'},'updated')).applied);
  await fixture('state','True|updated');
  view=await allow();
  const select=parameters(view,'Second choice','select');
  assert((await approved('select',select,'Second choice')).applied);
  await fixture('choice','1');
  console.log('Passed toggle, selection, text preview and manual-only field guards');

  view=await allow();
  const stale=request('invoke',parameters(view,'Advance counter','invoke'));
  await phase('approval');
  await cmd('rename');
  await cmd('accept');
  assert.match((await stale).error?.message,/STALE_VIEW/);
  assert.equal((await phase('paused')).reason,'COMPUTER_STALE_VIEW');
  assert.equal(await cmd('counter'),'1');
  await cmd('restore');

  view=await allow();
  const denied=request('invoke',parameters(view,'Advance counter','invoke'));
  await phase('approval');
  await cmd('alternate');
  const lost=await phase('paused');
  assert.equal(lost.reason,'COMPUTER_WINDOW_CHANGED');
  assert(!lost.capture&&!lost.target&&!lost.controls);
  assert.match((await denied).error?.message,/REVOKED/);
  assert.equal(await cmd('counter'),'1');
  await allow();
  await cmd('move');
  assert.equal((await phase('paused')).reason,'COMPUTER_WINDOW_CHANGED');
  await allow();
  await cmd('field');
  assert.equal((await phase('paused')).reason,'COMPUTER_WINDOW_CHANGED');
  await allow();
  await cmd('private');
  assert.equal((await phase('paused')).reason,'COMPUTER_SENSITIVE_WINDOW');
  await cmd('accept');
  await delay(200);
  assert.equal((await heartbeat()).reason,'COMPUTER_SENSITIVE_WINDOW');
  await cmd('plain');
  await allow();
  await cmd('pause');
  assert.equal((await phase('paused')).reason,'USER_PAUSED');
  view=await allow();
  const revoke=request('invoke',parameters(view,'Advance counter','invoke'));
  await phase('approval');
  await call('pause',{sessionId});
  assert.match((await revoke).error?.message,/REVOKED/);
  assert.equal(await cmd('counter'),'1');
  await call('stop',{sessionId});
  await strip(false);
  console.log('Passed loss of focus, geometry changes, password, local pause and revocation');

  await start();
  await allow();
  await agent.disconnect();
  await strip(false);
  assert.equal((await call('status')).phase,'stopped');
  await start();
  await allow();
  await delay(8400);
  await strip(false);
  assert.equal((await call('status')).phase,'stopped');
  console.log('Passed Agent disconnect and heartbeat expiry');
}finally{
  if(agent)await agent.close();
  if(qa.exitCode===null && qa.signalCode===null) {
    const ended=once(qa,'exit');
    qa.stdin.end('close\n');
    const closing=setTimeout(()=>qa.kill(),2000);
    try {await ended;} finally {clearTimeout(closing);}
  }
}
