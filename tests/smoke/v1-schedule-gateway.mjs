// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Disposable localhost users, gateway and device protocol fixture. Schedule
// definitions are manual-only, never registered with any real account.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { basicWorker, startV1Tls } from '../support/v1-tls.mjs';

const worker = basicWorker.replace("if(q.method==='turn/start') {",String.raw`
 if(q.method==='turn/interrupt')emit({method:'turn/completed',params:{threadId:p.threadId,turn:{id:p.turnId,status:'interrupted',items:[]}}});
 if(q.method==='turn/start' && p.input[0].text.includes('WAIT_FOR_INPUT')) {
   const turn={id:'waiting-'+(++n),status:'inProgress',items:[]};
   emit({id:q.id,result:{turn}});
   emit({method:'turn/started',params:{threadId:p.threadId,turn}});
   emit({id:'ask-'+n,method:'item/tool/requestUserInput',params:{threadId:p.threadId,turnId:turn.id,questions:[{id:'q',question:'Schedule fixture question'}]}});
   return;
 }
 if(q.method==='turn/start') {`);
const fixture=await startV1Tls({worker});
const sockets=new Set(), agentCalls=[];
const until=async (predicate,label)=>{
  for(let i=0;i<120;i++){const result=await predicate();if(result)return result;await delay(100);}
  throw Error('Timeout waiting for '+label);
};
const pair=async index=>fixture.request('/auth/device/pair',{code:await fixture.issue(index),name:'Disposable schedule fixture'});
const connect=async (pairing,suffix,callback)=>{
  const socket=new WebSocket(fixture.gateway+suffix,{ca:fixture.ca,headers:{Authorization:'Bearer '+pairing.deviceToken}});
  sockets.add(socket);
  socket.on('message',raw=>callback(JSON.parse(String(raw))));
  await once(socket,'open');
  return socket;
};
const close=async socket=>{const done=once(socket,'close');socket.close();await done;};
async function desktop(pairing) {
  const waiting=new Map(),events=[];
  const socket=await connect(pairing,'',msg=>{
    if(msg.type==='response')waiting.get(msg.requestId)?.(msg);
    else events.push(msg);
  });
  const request=(operation,payload={})=>new Promise((resolve,reject)=>{
    const requestId=randomUUID();
    const timer=setTimeout(()=>{waiting.delete(requestId);reject(Error('timeout '+operation));},6000);
    waiting.set(requestId,msg=>{
      clearTimeout(timer);waiting.delete(requestId);
      if(msg.ok)resolve(msg.data);else reject(Error(msg.error));
    });
    socket.send(JSON.stringify({type:'request',operation,payload,requestId}));
  });
  await request('session.initialize',{clientInfo:{name:'schedule-ui-fixture',version:'1'},capabilities:{}});
  return {socket,request,events};
}
async function device(pairing) {
  let acknowledged=false;
  const envelope=(type,payload,requestId)=>JSON.stringify({protocol:'agentrpc',version:1,type,payload,requestId,timestamp:new Date().toISOString(),nonce:randomUUID()});
  const socket=await connect(pairing,'/agent',msg=>{
    if(msg.type==='agent.hello_ack')acknowledged=true;
    if(msg.type!=='agent.request')return;
    agentCalls.push(msg.payload.method);
    const ok=msg.payload.method==='workspace/context';
    socket.send(envelope('agent.response',{ok,result:ok?{workspaceRoot:'D:/schedule-fixture',rules:[]}:undefined},msg.requestId));
  });
  socket.send(envelope('agent.hello',{deviceId:pairing.deviceId,agent:{
    deviceKey:pairing.deviceKey,workspaceRoot:'D:/schedule-fixture',os:'windows',arch:'x64',version:'fixture',
    capabilities:['remote-workspace/v1','client-paths/v1','workspace/context'],
  }}));
  await until(()=>acknowledged,'device ready');
  return socket;
}

try {
  const a=await pair(0),b=await pair(1);
  let agent=await device(a),ui=await desktop(a);
  const peer=await desktop(b);
  const threadId=(await ui.request('conversation.create',{permissionMode:'ask'})).thread.id;
  const act=(action,body={})=>ui.request('schedule.action',{threadId,action,...body});
  const request={name:'One offline test',prompt:'Check the fixture',enabled:false,requestId:randomUUID(),readOnly:true,
    rule:{kind:'weekdays',timeZone:'Asia/Shanghai',at:'10:15'},model:'fixture'};
  assert.equal((await act('preview',{rule:request.rule})).instants.length,5);
  const {definition}=await act('save',request);
  assert.equal(definition.permission,'ask');
  assert.equal(definition.directory,'D:/schedule-fixture');
  assert.equal((await act('save',request)).definition.id,definition.id);
  assert.deepEqual((await peer.request('schedule.action',{threadId,action:'list'})).definitions,[]);
  await assert.rejects(peer.request('schedule.action',{threadId,action:'run',id:definition.id,revision:1,requestId:randomUUID()}),/SCHEDULE_NOT_FOUND/);
  const find=async (id,status)=>until(async()=>{
    const row=(await act('list')).runs.find(run=>run.id===id);
    if(row?.status==='failed')throw Error(JSON.stringify(row));
    return row?.status===status?row:undefined;
  },status);
  await close(agent);
  const begin={id:definition.id,revision:1,requestId:randomUUID()};
  const first=(await act('run',begin)).run;
  assert.equal((await act('run',begin)).run.id,first.id);
  await find(first.id,'waitingDevice');
  agent=await device(a);
  const completed=await find(first.id,'succeeded');
  assert.equal(completed.execution.result,'Protocol fixture received one turn');
  assert.notEqual(completed.execution.threadId,threadId);
  assert.equal((await act('list')).runs.length,1);
  const eventsBeforeRead=ui.events.length;
  assert.equal((await act('read',{runId:first.id})).run.snapshot.prompt,request.prompt);
  assert.equal((await act('list')).unread,0);
  assert(ui.events.slice(eventsBeforeRead).some(e=>e.name==='schedule/changed' && e.data.runId===first.id && e.data.unread===false));
  const {definition:edited}=await act('save',{...request,id:definition.id,revision:1,requestId:randomUUID(),prompt:'WAIT_FOR_INPUT'});
  const second=(await act('run',{id:edited.id,revision:2,requestId:randomUUID()})).run;
  const approval=await find(second.id,'approval');
  assert(approval.execution.approval.expiresAt>Date.now());
  assert(ui.events.some(e=>e.type==='approval.request'));
  assert(!peer.events.some(e=>e.type==='approval.request'||e.name==='schedule/changed'));
  await close(ui.socket);
  ui=await desktop(a);
  await find(second.id,'cancelled');
  assert.equal((await act('list')).runs.length,2);
  assert.deepEqual(agentCalls,['workspace/context','workspace/context','workspace/context']);
  await close(ui.socket);
  await close(peer.socket);
  await close(agent);
  await fixture.close();
  await fixture.start();
  ui=await desktop(a);
  const recovered=await act('list');
  assert.deepEqual(recovered.runs.map(r=>r.status),['cancelled','succeeded']);
  assert.equal(recovered.definitions[0].revision,2);
  assert.deepEqual((await act('save',request)).definition,recovered.definitions[0]);
  await assert.rejects(act('save',{...request,prompt:'changed during retry'}),/SCHEDULE_REQUEST_CONFLICT/);
  assert.equal((await act('list')).definitions.length,1);
  assert.equal((await act('read',{runId:first.id})).run.snapshot.prompt,request.prompt);
  await act('remove',{id:edited.id,revision:2});
  assert.equal((await act('list')).definitions.length,0);
  console.log(JSON.stringify({ok:true,checks:['preview','owner','offline','resume','idempotency','approval','UI loss','cold restart','revision','inbox','delayed save after edit','read notification']}));
} finally {
  for(const socket of sockets)socket.terminate();
  await fixture.close();
}
