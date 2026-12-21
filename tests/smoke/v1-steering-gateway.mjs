// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// T04. A real loopback TLS gateway with a disposable owner and an instrumented
// protocol Worker. No external provider or user operation is involved.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocket} from 'ws';
import {basicWorker,startV1Tls} from '../support/v1-tls.mjs';

const worker=basicWorker.slice(0,basicWorker.indexOf(" if(q.method==='turn/start') {"))
  .replace('const threads=new Map();','const threads=new Map(),audit=new Map(),waiting=new Map();')+String.raw`
 if(q.method==='model/list')result.audit=Object.fromEntries(audit);
 const thread=threads.get(p.threadId),history=thread?.turns,prior=history?.at(-1);
 const stats=audit.get(p.threadId);
 const finish=turn=>{
   turn.status='completed';thread.status={type:'idle'};
   emit({method:'turn/completed',params:{threadId:p.threadId,turn}});
 };
 const refused=(code=-32600,message='no active turn to steer')=>emit({id:q.id,error:{code,message}});
 if(q.method==='turn/start'){
   const record=stats||{starts:0,steers:0,reads:0,interrupts:0};
   audit.set(p.threadId,record);record.starts++;
   const turn={id:'turn-'+(++n),status:'inProgress',items:[{type:'userMessage',content:p.input}]};
   history.push(turn);thread.status={type:'active'};
   emit({method:'turn/started',params:{threadId:p.threadId,turn}});
   result={turn};
   if(record.starts>1||p.input[0].text==='finish-before-stop')finish(turn);
   if(record.starts>1&&record.mode==='lost-start-ack')return;
 }
 if(q.method==='turn/steer'){
   const mode=stats.mode=p.input[0].text;
   stats.steers++;
   if(['accepted','accept-with-error','lost-steer-ack'].includes(mode))
     prior.items.push({type:'userMessage',content:p.input});
   if(prior.status==='inProgress')finish(prior);
   if(mode==='accepted')result={turnId:prior.id};
   else if(mode==='wrong-response')result={turnId:'unrelated'};
   else if(mode==='provider-error')return refused(-32603);
   else if(mode==='rejected')return refused(-32600,'cannot steer a review turn');
   else if(mode==='stop-before-rejection'){waiting.set(p.threadId,refused);return;}
   else if(mode==='late-rejection'){setTimeout(refused,52000);return;}
   else if(['lost-steer-ack','uncertain'].includes(mode))return;
   else return refused();
 }
 if(q.method==='thread/read'&&stats?.mode){
   stats.reads++;
   if(stats.mode==='stop-before-read'&&stats.reads===1){
     waiting.set(p.threadId,()=>emit({id:q.id,result}));return;
   }
   if(stats.mode==='other-thread')result={thread:{...thread,id:'unrelated'}};
   if(stats.mode==='active-again')result={thread:{...thread,status:{type:'active'}}};
 }
 if(q.method==='turn/interrupt'){
   stats.interrupts++;
   waiting.get(p.threadId)?.();waiting.delete(p.threadId);
   if(prior.status==='inProgress')finish(prior);
 }
 if(q.id!==undefined)emit({id:q.id,result});
});
`;

const fixture=await startV1Tls({worker});
const sockets=[],pending=new Map();
const checks=[];
async function until(fn,timeoutMs=6000){
  const limit=Date.now()+timeoutMs;
  while(Date.now()<limit){if(await fn())return;await delay(60);}
  throw Error('Expected gateway condition did not arrive');
}
try{
  const pair=await fixture.request('/auth/device/pair',{code:await fixture.issue(),name:'Steer QA'});
  const connect=async(suffix,receive)=>{
    const socket=new WebSocket(fixture.gateway+suffix,{ca:fixture.ca,headers:{Authorization:'Bearer '+pair.deviceToken}});
    sockets.push(socket);
    socket.on('message',data=>receive(JSON.parse(String(data))));
    await once(socket,'open');return socket;
  };
  const frame=(type,payload,requestId)=>JSON.stringify({protocol:'agentrpc',version:1,type,payload,requestId,timestamp:new Date().toISOString(),nonce:randomUUID()});
  let ready=false;
  const agent=await connect('/agent',msg=>{
    if(msg.type==='agent.hello_ack')ready=true;
    if(msg.type==='agent.request'){
      assert.equal(msg.payload.method,'workspace/context');
      agent.send(frame('agent.response',{ok:true,result:{workspaceRoot:'D:/qa',rules:[]}},msg.requestId));
    }
  });
  agent.send(frame('agent.hello',{deviceId:pair.deviceId,agent:{deviceKey:pair.deviceKey,
    workspaceRoot:'D:/qa',os:'windows',arch:'x64',version:'fixture',capabilities:['remote-workspace/v1','client-paths/v1','workspace/context']}}));
  await until(()=>ready);
  const socket=await connect('',msg=>{if(msg.type==='response')pending.get(msg.requestId)?.(msg);});
  const request=(operation,payload={})=>new Promise((resolve,reject)=>{
    const requestId=randomUUID();
    const timer=setTimeout(()=>{pending.delete(requestId);reject(Error('Fixture timeout '+operation));},operation==='conversation.turn.steer'?62000:6000);
    pending.set(requestId,msg=>{
      clearTimeout(timer);pending.delete(requestId);
      if(msg.ok)resolve(msg.data);else reject(Error(msg.error));
    });
    socket.send(JSON.stringify({type:'request',requestId,operation,payload}));
  });
  await request('session.initialize',{clientInfo:{name:'steer-qa',version:'1'},capabilities:{}});
  async function thread(mode){
    const threadId=(await request('conversation.create',{permissionMode:'ask'})).thread.id;
    const input=text=>[{type:'text',text}];
    const message=()=>({threadId,clientMessageId:randomUUID()});
    const turnId=(await request('conversation.turn.create',{...message(),input:input(mode==='stop-first'?'finish-before-stop':'original')})).turn.id;
    const key=message(),payload={...key,expectedTurnId:turnId,input:input(mode)};
    const audit=async()=>(await request('model.list')).audit[threadId];
    return {threadId,turnId,
      audit,steer:()=>request('conversation.turn.steer',payload),
      start:()=>request('conversation.turn.create',{...message(),input:input('queued')}),
      status:()=>request('conversation.message.status',key),
      cancel:()=>request('conversation.turn.cancel',{threadId,turnId}),
      async verify(starts,steers=1){
        const a=await audit();
        assert.deepEqual([a.starts,a.steers],[starts,steers],mode+' should never replay');
        checks.push(mode);
      },
    };
  }
  for(const mode of ['accepted','continued','accept-with-error']){
    const t=await thread(mode);
    const response=await t.steer();
    assert.equal(response.started,mode==='continued',mode);
    assert.equal(response.turnId===t.turnId,mode!=='continued');
    assert.equal((await t.steer()).turnId,response.turnId);
    assert.equal((await t.status()).status,'sent');
    await t.verify(mode==='continued'?2:1);
  }
  for(const mode of ['rejected','provider-error','other-thread','active-again']){
    const t=await thread(mode);
    await assert.rejects(t.steer(),/cannot steer|no active turn/);
    assert.equal((await t.status()).status,'failed');
    await t.verify(1);
  }
  for(const mode of ['stop-first','stop-before-rejection','stop-before-read']){
    const t=await thread(mode);
    if(mode==='stop-first'){
      await t.cancel();
      await assert.rejects(t.steer(),/SUBMISSION_CANCELLED/);
      assert(['absent','failed'].includes((await t.status()).status));
    }else{
      const rejected=assert.rejects(t.steer(),/SUBMISSION_CANCELLED|no active turn/);
      await until(async()=>{const a=await t.audit();return mode==='stop-before-rejection'?a.steers===1:a.reads===1;});
      await t.cancel();await rejected;
      assert.equal((await t.status()).status,'failed');
    }
    await t.verify(1,mode==='stop-first'?0:1);
  }
  const wrong=await thread('wrong-response');
  await assert.rejects(wrong.steer(),/Turn ID/);
  assert.equal((await wrong.status()).status,'unknown');
  await assert.rejects(wrong.steer(),/尚未确认/);
  await assert.rejects(wrong.start(),/待确认/);
  await wrong.verify(1);

  // Opt-in real 50 s gateway deadline. Concurrent threads avoid shortening
  // production timeouts or replacing the clock of the real gateway process.
  if(process.argv.includes('--timeout')){
    const delayed=[];
    for(const mode of ['uncertain','late-rejection','lost-steer-ack','lost-start-ack']){
      const t=await thread(mode);
      delayed.push({mode,t,rejected:assert.rejects(t.steer(),/超时.*未知/)});
      await until(async()=>(await t.audit()).steers===1);
    }
    await Promise.all(delayed.map(async({mode,t,rejected})=>{
      await rejected;
      const expected=mode==='uncertain'?'unknown':mode==='late-rejection'?'failed':'sent';
      await until(async()=>(await t.status()).status===expected,10000);
      if(expected==='unknown'){
        await assert.rejects(t.steer(),/尚未确认/);
        await assert.rejects(t.start(),/待确认/);
      }
      if(expected==='sent')assert.equal((await t.steer()).started,mode==='lost-start-ack');
      await t.verify(mode==='lost-start-ack'?2:1);
    }));
  }
  console.log(JSON.stringify({status:'V1_STEERING_GATEWAY_OK',checks}));
}finally{
  for(const reply of pending.values())reply({ok:false,error:'Fixture closed'});
  for(const socket of sockets)socket.terminate();
  await fixture.close();
}
