// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Local Windows integration. Only the App Server is scripted. No remote
// account, production configuration, installed client or model is used.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {startV1Tls} from '../support/v1-tls.mjs';
import {withPairedDevice} from '../support/v1-device-proof.mjs';
import {startComputerFixture,until} from '../support/v1-computer-window.mjs';

// Validate the actual tool response inside the stub. Return only assertions,
// never the image, window details, or consent token, over the test control RPC.
const worker=String.raw`
const emit=msg=>process.stdout.write(JSON.stringify(msg)+'\n');
const pending=new Map(), threads=new Map();
let next=0,threadId,turnId,stage='idle',frames=0,described=false,manualClick=false;
function request(tool,args,receive) {
  const id='qa-'+ ++next;
  pending.set(id,receive);
  emit({id,method:'item/tool/call',params:{threadId,turnId,namespace:'yuan_zhou_device_approval',tool,arguments:args}});
}
function action(name,params,receive) {
  stage=name;
  const cmd={program:'codexia.tools',args:['computer',name,JSON.stringify(params)]};
  request('prepare',{tool:'device_exec',arguments:cmd},prep=>{
    if(!prep?.success) return fail(prep);
    const {mode,token}=JSON.parse(prep.contentItems[0].text);
    if(mode!=='auto'||!token) { stage='wrong approval mode';return; }
    const outcome=name==='click'&&manualClick?'unavailable':'approved';
    request('complete',{token,outcome},res=>{
      if(!res?.success)return fail(res);
      const [text,image]=res.contentItems;
      if(!image?.imageUrl?.startsWith('data:image/png;base64,iVBOR')||image.type!=='inputImage'||
          text.type!=='inputText'||/iVBOR|"capture"/.test(text.text)) {stage='bad image transport';return;}
      const view=JSON.parse(text.text).result;
      if(view.phase!=='active'||!view.frame?.width||!view.automatic||!view.sessionId||!view.version) {
        stage='invalid receipt';return;
      }
      ++frames;
      receive(view);
    });
  });
}
function fail(result) {
  stage='error '+(result?.contentItems?.[0]?.text?.match(/[A-Z_]{5,}/)?.[0]??'unknown');
}
function finish(status) {
  const turn={id:turnId,status,items:[]};
  emit({method:'turn/completed',params:{threadId,turn}});
}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line),p=q.params??{};
 const receive=pending.get(q.id);
 if(receive){pending.delete(q.id);receive(q.result);return;}
 if(!q.method)return;
 let result={};
 if(q.method==='initialize')result={userAgent:'windows-qa yuan-zhou-remote-workspace/1 yuan-zhou-device-approval/1 yuan-zhou-conversation-read/1 yuan-zhou-plan-goal/1'};
 if(q.method==='model/list')result={data:[],nextCursor:null,stage,frames,described};
 if(q.method==='thread/list')result={data:[...threads.values()],nextCursor:null};
 if(q.method==='thread/loaded/list')result={data:[...threads.keys()],nextCursor:null};
 if(q.method==='thread/start'){
   described=JSON.stringify(p).includes('useApp')&&JSON.stringify(p).includes('@电脑');
   const thread={id:'qa-thread-'+ ++next,turns:[]};
   threads.set(thread.id,thread);result={thread};
 }
 if(['thread/read','thread/resume'].includes(q.method))result={thread:threads.get(p.threadId)};
 if(q.method==='turn/start') {
   threadId=p.threadId;turnId='qa-turn-'+ ++next;
   result={turn:{id:turnId,status:'inProgress',items:[]}};
 }
 if(q.id!==undefined)emit({id:q.id,result});
 if(q.method==='turn/interrupt')finish('interrupted');
 if(q.method!=='turn/start')return;
 emit({method:'turn/started',params:{threadId,turn:result.turn}});
 const mode=p.input[0].text;
 manualClick=mode.includes('review');
 action('useApp',{app:'YuanWindowFixture.exe',language:'en'},view=>{
   if(!mode.includes('click')) {stage='holding';return;}
   const button=view.controls.find(c=>c.name==='Advance counter');
   if(!button){stage='button missing';return;}
   if(!button.imagePoint){stage='point missing';return;}
   action('click',{sessionId:view.sessionId,version:view.version,...button.imagePoint},updated=>{
       if(!updated.applied||updated.version===view.version) {stage='stale receipt';return;}
       stage='completed';
       finish('completed');
     });
 });
});
`;

function desktopPipe(cp) {
  const pending=new Map();
  createInterface({input:cp.stdout}).on('line',line=>{
    const msg=JSON.parse(line);
    pending.get(msg.id)?.(msg);
  });
  return (method,params={})=>new Promise((resolve,reject)=>{
    const id=randomUUID();
    const timer=setTimeout(()=>{pending.delete(id);reject(Error('Local timeout '+method));},6000);
    pending.set(id,msg=>{
      clearTimeout(timer);pending.delete(id);
      if(msg.ok)resolve(msg.result);else reject(Error(msg.error));
    });
    cp.stdin.write(JSON.stringify({id,method,params})+'\n');
  });
}

const tls=await startV1Tls({worker});
let fixture;
try {
  fixture=await startComputerFixture();
  const {qa,cmd}=fixture;
  await withPairedDevice({gateway:tls.gateway,caPath:tls.caPath,windowPid:qa.pid},await tls.issue(),
    async({call,events,agent})=>{
      await cmd('bind:'+agent.pid);
      const local=desktopPipe(agent);
      const status=()=>call('model.list');
      const expectStage=stage=>until(status,s=>{
        if(s.stage?.startsWith('error'))throw Error(s.stage);
        return s.stage===stage;
      },stage,15000);
      const {thread}=await call('conversation.create',{permissionMode:'auto'});
      const threadId=thread.id;
      const start=async text=>(await call('conversation.turn.create',{threadId,clientMessageId:randomUUID(),
        input:[{type:'text',text:'@电脑 '+text}]})).turn.id;
      const prompt=async()=>{
        await until(()=>cmd('description'),s=>s.includes('window images with the central model'),'local approval',12000);
        assert.equal((await local('computer/activity')).phase,'confirming');
      };
      const stopped=async()=>{
        await until(()=>cmd('strip'),v=>v==='False','native strip closed');
        assert.equal((await local('computer/activity')).phase,'stopped');
      };
      const done=async id=>until(()=>events.some(e=>e.eventType==='turn.completed'&&e.data?.turn?.id===id),Boolean,'turn end');
      assert.deepEqual(await local('computer/permissions'),{apps:[]});
      assert((await status()).described,'Computer Use instructions were missing');
      const first=await start('click');
      await prompt();
      assert.equal((await status()).frames,0);
      await cmd('always');
      assert.equal((await expectStage('completed')).frames,2);
      await done(first);
      await stopped();
      assert.equal(await cmd('counter'),'1');
      const app='yuanwindowfixture.exe';
      assert.deepEqual(await local('computer/permissions'),{apps:[app]});
      const review=await start('review click');
      await until(()=>local('computer/activity'),s=>s.phase==='approval','native input review',12000);
      assert.equal(await cmd('counter'),'1','A preview cannot dispatch an input');
      await until(()=>cmd('description'),text=>text.includes('Advance counter'),'review label');
      await cmd('accept');
      await done(review);
      assert.equal((await expectStage('completed')).frames,4);
      assert.equal(await cmd('counter'),'2');
      await stopped();
      const second=await start('hold');
      assert.equal((await expectStage('holding')).frames,5);
      const active=await local('computer/activity');
      assert.equal(active.application,app);
      assert.deepEqual(Object.keys(active).sort(),['application','phase','reason','sessionId']);
      await assert.rejects(local('computer/stopTask',{sessionId:'stale'}),/SESSION_CHANGED/);
      // The real gateway, and only the gateway, keeps the device lease alive.
      await delay(8500);
      assert.equal((await local('computer/activity')).phase,'active');
      assert.deepEqual(await local('computer/revoke',{app}),{apps:[]});
      await stopped();
      await call('conversation.turn.cancel',{threadId,turnId:second});
      await done(second);
      const third=await start('hold');
      await prompt();
      await call('conversation.turn.cancel',{threadId,turnId:third});
      await done(third);
      await stopped();
      assert.equal((await status()).frames,5,'late capture on cancellation');
      assert.equal(await cmd('counter'),'2');
      assert(!JSON.stringify(events).includes('iVBOR'),'Unexpected image in UI events');
    });
  console.log('Passed local WSS device pairing, real foreground click, visual feedback, heartbeat, revocation, cancellation and device cleanup (scripted Worker)');
} finally {
  try {await fixture?.close();}finally{await tls.close();}
}
