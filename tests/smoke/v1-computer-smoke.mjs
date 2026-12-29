// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startV1Agent } from '../support/v1-agent.mjs';
import { startComputerFixture, until } from '../support/v1-computer-window.mjs';

const {qa,cmd,close}=await startComputerFixture();
let agent,sessionId;
const call=async(action,params={},options)=>{
  // Keep the caller's stack on failures. Never put the window title, input
  // text, control descriptions or captured image in regression diagnostics.
  try{return await agent.call('computer',action,params,options);}
  catch(error){throw Object.assign(Error(action+' '+error.message),{code:error.code});}
};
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
  agent=await startV1Agent({env:{YUANZHOU_COMPUTER_QA_PID:String(qa.pid)}});
  await cmd('bind:'+agent.pid);
  let view;
  const continuousOnly=process.argv.includes('--continuous');
  if(!continuousOnly){
  await assert.rejects(call('start'),/CONFIRMATION_REQUIRED/);
  await start(true);
  assert.equal((await call('status',{}, {threadId:'other-thread'})).phase,'stopped');
  await assert.rejects(call('heartbeat',{sessionId:'old'}),/SESSION_CHANGED/);
  await assert.rejects(call('start',{confirmed:true}),/COMPUTER_BUSY/);
  view=await allow(true);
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
  }

  const turn = {override:{__computerTurn:'qa-turn'}};
  const automatic = (action, params={}) => call(action,{...params,confirmed:true},turn);
  const app = 'YuanWindowFixture.exe';
  const waitFor = (expected) => until(()=>automatic('heartbeat',{sessionId}),data=>{
    if(data.phase==='paused')throw Error('Task paused: '+data.reason);
    return data.phase===expected;
  },expected,12000);
  async function openApp(approval) {
    await focus();
    await until(()=>cmd('idle'),v=>v==='True','fixture must be idle before a new task',10000);
    sessionId=(await automatic('useApp',{app,language:'en'})).sessionId;
    if (approval) {
      const pending=await waitFor('confirming');
      assert(!pending.controls&&!pending.capture&&!pending.target);
      await until(()=>cmd('description'),v=>v.includes('window images with the central model')&&v.includes('across chats'),'app consent');
      await cmd(approval);
    }
    view=await waitFor('active');
    checkImage(view);
    assert.equal(view.target.pid,qa.pid);
    assert.equal(view.automatic,true);
    assert(!(await automatic('heartbeat',{sessionId})).capture);
  }
  const center = label => {
    const [l,t,r,b]=view.controls.find(x=>x.name===label).rect;
    return {x:Math.floor((l+r)/2)-view.target.rect[0],y:Math.floor((t+b)/2)-view.target.rect[1]};
  };
  async function act(action,params,confirm=false,before) {
    // This direct Agent test stands in for the gateway's periodic heartbeat.
    assert.equal((await automatic('heartbeat',{sessionId})).phase,'active');
    const old=view.version;
    const value=automatic(action,{sessionId,version:old,...params}).then(data=>({data}),error=>({error}));
    if(confirm){
      await waitFor('approval');
      await before?.();
      await cmd('accept');
    }
    const {data,error}=await value;
    if(error)throw Error(error.message+' after '+(await automatic('heartbeat',{sessionId})).reason);
    assert.equal(data.phase,'active',action+' failed: '+data.reason);
    assert.notEqual(data.version,old);
    assert.equal(data.applied,true);
    assert.equal(data.sessionId,sessionId);
    assert.equal(data.automatic,true);
    checkImage(data);
    view=data;
    await assert.rejects(automatic('click',{sessionId,version:old,x:2,y:3}),/STALE_VIEW/);
  }
  await assert.rejects(call('useApp',{app,confirmed:true}),/TURN_REQUIRED/);
  await assert.rejects(automatic('useApp',{app:'cmd.exe'}),/SENSITIVE_WINDOW/);
  await openApp('accept');
  await assert.rejects(call('heartbeat',{sessionId}),/TURN_MISMATCH/);
  await assert.rejects(call('observe',{sessionId,version:view.version},{override:{__computerTurn:'another'}}),/TURN_MISMATCH/);
  await assert.rejects(automatic('click',{sessionId,version:view.version,x:-1,y:120}),/INVALID_INPUT/);
  await assert.rejects(automatic('press',{sessionId,version:view.version,keys:'Win+R'}),/KEY_UNSUPPORTED/);
  await act('invoke',parameters(view,'Advance counter','invoke'));
  await fixture('counter',continuousOnly?'1':'2');
  await act('click',center('Advance counter'));
  await fixture('counter',continuousOnly?'2':'3');
  await act('click',center('Send fixture'),true,async()=>{
    assert.equal(await cmd('submissions'),'0','Submission must wait for local confirmation');
    assert((await cmd('description')).includes('Send fixture'));
  });
  await fixture('submissions','1');
  await act('click',center('Example text'));
  await act('press',{keys:'Ctrl+A'});
  await act('type',{text:'远舟 QA 123'});
  if(process.argv.includes('--repeat-input')){
    for(let i=0;i<20;i++)await act('press',{keys:i%2?'Right':'Left'});
  }
  await fixture('state',(continuousOnly?'False':'True')+'|远舟 QA 123');
  const [sx,sy]=(await cmd('surface')).split('|').map(Number);
  const p={x:sx-view.target.rect[0],y:sy-view.target.rect[1]};
  await act('move',p);
  await act('scroll',{...p,dy:1});
  await act('click',{...p,button:'right'},true);
  await fixture('right-clicks','1');
  await act('click',{...p,count:2},true);
  await act('drag',{...p,toX:p.x+45,toY:p.y},true);
  await fixture('gestures','1|True|True');
  await automatic('finish',{sessionId});
  await strip(false);
  console.log('Passed continuous UIA, refreshed visual frames, submit review, Chinese input, hotkeys, scroll, double and right click, drag and replay checks');
  await openApp('always');
  await automatic('finish',{sessionId});
  await strip(false);
  await openApp();
  const operationId=randomUUID();
  const params={sessionId,version:view.version,...center('Advance counter'),confirmed:true};
  const initialCount=await cmd('counter');
  await assert.rejects(automatic('review',{operationId,action:'useApp',params}),/ACTION_UNSUPPORTED/);
  const proposal=automatic('review',{operationId,action:'click',params});
  await waitFor('approval');
  await cmd('accept');
  assert.deepEqual(await proposal,{sessionId,version:view.version,approved:true,operationId});
  assert.equal(await cmd('counter'),initialCount,'Review alone must not dispatch input');
  await assert.rejects(call('click',{...params,x:params.x+1},{...turn,operationId}),/REVOKED/);
  assert.equal(await cmd('counter'),initialCount,'A changed operation cannot consume an approval');
  await call('stop',{sessionId});
  await strip(false);
  await openApp();
  const pending=automatic('press',{sessionId,version:view.version,keys:'Enter'}).catch(error=>error);
  await waitFor('approval');
  await cmd('pause');
  assert.match((await pending).message,/REVOKED/);
  await call('stop',{sessionId});
  await strip(false);
  await openApp();
  assert.equal(await cmd('takeover'),'ok');
  const interrupted=await until(()=>automatic('heartbeat',{sessionId}),r=>r.phase==='paused','local cursor takeover');
  assert.equal(interrupted.reason,'COMPUTER_USER_TAKEOVER');
  assert(!interrupted.controls&&!interrupted.target&&!interrupted.capture);
  await assert.rejects(automatic('click',{sessionId,version:view.version,x:12,y:20}),/STALE_VIEW/);
  await call('stop',{sessionId});
  await strip(false);
  if(process.argv.includes('--emergency')){
    await openApp();
    const shortcut=(await cmd('headline')).match(/Ctrl \+ Alt \+ Shift \+ F(?:8|9|10)\b/);
    assert(shortcut,'The registered emergency key must be visible');
    console.log('Emergency stop check on the disposable window. Press '+shortcut[0]);
    await until(async()=>{
      const visible=await cmd('strip');
      if(visible==='True')await automatic('heartbeat',{sessionId});
      return visible;
    },s=>s==='False','emergency stop',45000);
    assert.equal((await call('status')).phase,'stopped');
    console.log('Passed registered emergency stop');
  }
  await openApp();
  await agent.disconnect();
  await strip(false);
  assert.equal((await call('status')).phase,'stopped');
  console.log('Passed remembered app grant, explicit submit review, user pause, cursor takeover and disconnect in a model task');
}finally{
  if(agent)await agent.close();
  await close();
}
