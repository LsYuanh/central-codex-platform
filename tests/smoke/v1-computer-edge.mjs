// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// No browser automation protocol. Both foreground apps use the real Windows
// computer provider. A private loopback page records only its own button.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {startComputerFixture,until} from '../support/v1-computer-window.mjs';
import {startV1Agent} from '../support/v1-agent.mjs';

const {qa,cmd,close}=await startComputerFixture();
const nonce=randomUUID();
let count=0,changeFocus=false,focusChanged=false;
const server=createServer((req,res)=>{
  if(req.method==='GET'&&req.url==='/'+nonce){
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end(`<!doctype html><title>YuanZhou QA web ${nonce}</title>
      <main style="padding:60px"><h1>Local test</h1>
      <button style="font-size:24px;padding:16px" onclick="fetch('/${nonce}/clicked',{method:'POST'});this.style.background='lightgreen';first.focus()">Advance browser counter</button>
      <p><input id="first" aria-label="First field"><input id="second" aria-label="Second field"></p>
      <script>
        const check = setInterval(async () => {
          if ((await (await fetch('/${nonce}/focus',{cache:"no-store"})).text()) !== 'change') return;
          clearInterval(check);
          second.focus();
          if(document.activeElement===second)await fetch('/${nonce}/changed',{method:'POST'});
        }, 180);
      </script></main>`);
  }else if(req.method==='POST'&&req.url==='/'+nonce+'/clicked'){
    count++;res.end('ok');
  }else if(req.method==='GET'&&req.url==='/'+nonce+'/focus'){
    res.end(changeFocus?'change':'wait');
  }else if(req.method==='POST'&&req.url==='/'+nonce+'/changed'){
    focusChanged=true;res.end('ok');
  }else{res.writeHead(404);res.end();}
});
let agent;
try{
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  await cmd('edge:'+server.address().port+':'+nonce);
  await delay(2400);
  if(await cmd('edge-focused')!=='ready'){
    console.log('Waiting for foreground on the disposable YuanZhou QA web '+nonce);
    await until(()=>cmd('edge-focused'),s=>s==='ready','Edge foreground',60000);
  }
  const edge=Number(await cmd('edge-pid'));
  assert(Number.isInteger(edge)&&edge>0);
  agent=await startV1Agent({env:{YUANZHOU_COMPUTER_QA_PID:[qa.pid,edge].join(',')}});
  await cmd('bind:'+agent.pid);
  const task={override:{__computerTurn:'local-window-switch'}};
  const call=(action,params={})=>agent.call('computer',action,{...params,confirmed:true},task);
  let sessionId;
  const phase=async expected=>until(()=>call('heartbeat',{sessionId}),state=>{
    if(state.phase==='paused'||state.phase==='stopped')throw Error('Unexpected '+state.phase+' '+state.reason);
    return state.phase===expected;
  },expected,15000);
  async function open(app,pid){
    sessionId=(await call('useApp',{app,language:'en'})).sessionId;
    const pending=await phase('confirming');
    assert(!pending.capture&&!pending.target);
    await until(()=>cmd('description'),v=>v.includes('window images with the central model'),'local consent');
    await cmd('accept');
    const view=await phase('active');
    assert.equal(view.target.pid,pid);
    assert(view.capture.data.startsWith('iVBOR') && view.version);
    return view;
  }
  async function finish(){
    await call('finish',{sessionId});
    await until(()=>cmd('strip'),s=>s==='False','closing the previous strip');
  }
  const browser=await open('Edge',edge);
  const button=browser.controls.find(row=>row.name==='Advance browser counter');
  assert(button,'Expected an actionable test button in Edge');
  const [l,t,r,b]=button.rect;
  const [x,y,xx,yy]=browser.target.rect;
  const after=await call('click',{sessionId,version:browser.version,
    x:Math.floor(((l+r)/2-x)*browser.capture.width/(xx-x)),
    y:Math.floor(((t+b)/2-y)*browser.capture.height/(yy-y))});
  assert.equal(after.phase,'active',after.reason);
  assert(after.applied && after.capture?.data!==browser.capture.data);
  await until(()=>count,n=>n===1,'exactly one local browser click');
  await finish();
  const first=sessionId;
  await cmd('focus');
  if(await cmd('focused')!=='True')console.log('Waiting for foreground on the disposable YuanZhou QA synthetic window.');
  await until(()=>cmd('focused'),s=>s==='True','WinForms foreground',45000);
  const next=await open('YuanWindowFixture.exe',qa.pid);
  assert.notEqual(first,sessionId);
  await assert.rejects(call('click',{sessionId:first,version:browser.version,x:5,y:5}),/SESSION_CHANGED/);
  const control=next.controls.find(row=>row.name==='Advance counter');
  const result=await call('invoke',{sessionId,version:next.version,controlId:control.id});
  assert(result.applied);
  assert.equal(await cmd('counter'),'1');
  await finish();
  console.log('Passed foreground Edge with fresh profile, scoped PNG, verified browser click and new app authorization in one turn');

  // Both input fields belong to the same browser HWND. Changing focus with
  // page script must invalidate the old target even without physical input.
  if(await cmd('edge-focused')!=='ready'){
    console.log('Waiting for foreground on the disposable YuanZhou QA web '+nonce);
    await until(()=>cmd('edge-focused'),s=>s==='ready','Edge return',45000);
  }
  const returned=await open('Edge',edge);
  assert.equal(returned.editFocused,true);
  changeFocus=true;
  await until(()=>focusChanged,Boolean,'the test page focused the second field');
  const paused=await until(()=>call('heartbeat',{sessionId}),s=>s.phase==='paused','changed browser field');
  assert.equal(paused.reason,'COMPUTER_WINDOW_CHANGED');
  assert(!paused.capture&&!paused.controls);
  await assert.rejects(call('type',{sessionId,version:returned.version,text:'stale'}),/STALE_VIEW/);
  await call('stop',{sessionId});
  await cmd('edge-close');
  console.log('Passed browser field focus change and refused stale keyboard input');
}finally{
  await agent?.close();
  await close();
  server.closeAllConnections();
  server.close();
}
