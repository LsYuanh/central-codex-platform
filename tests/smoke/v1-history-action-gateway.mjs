// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Disposable TLS loopback, two owners, two devices for one owner. The protocol
// worker rejects replayed commands, approvals and accidental native fork operations.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { basicWorker, startV1Tls } from '../support/v1-tls.mjs';

const worker = basicWorker
.replace("const thread={id:", "if(p.developerInstructions.includes('SOURCE_ONLY')) throw Error('source injected as instruction'); const thread={id:")
.replace("const done={...turn,status:'completed',items:[item]};",
 "const done={...turn,status:'completed',items:[{type:'userMessage',content:p.input},item,{type:'commandExecution',aggregatedOutput:'NO_TOOL_REPLAY'},{type:'approval',body:'NO_APPROVAL_REPLAY'}]};")
.replace("text:'Protocol fixture received one turn'", "text:'Context blocks '+p.input.filter(x=>x.text?.includes('End of quoted historical data.')).length")
.replace("if(!q.method)return;", "if(!q.method)return; if(['thread/fork','thread/compact/start','thread/rollback'].includes(q.method)) throw Error('unverified native history RPC');")
.replace("if(q.method==='turn/start') {",String.raw`
 if(q.method==='turn/start' && (JSON.stringify(p).includes('NO_TOOL_REPLAY')||JSON.stringify(p).includes('NO_APPROVAL_REPLAY')))throw Error('replayed source operations');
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
const pair=async index=>fixture.request('/auth/device/pair',{code:await fixture.issue(index),name:'Disposable history fixture'});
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
  await request('session.initialize',{clientInfo:{name:'history-ui-fixture',version:'1'},capabilities:{}});
  return {socket,request,events};
}
async function device(pairing,root) {
  let acknowledged=false;
  const envelope=(type,payload,requestId)=>JSON.stringify({protocol:'agentrpc',version:1,type,payload,requestId,timestamp:new Date().toISOString(),nonce:randomUUID()});
  const socket=await connect(pairing,'/agent',msg=>{
    if(msg.type==='agent.hello_ack')acknowledged=true;
    if(msg.type!=='agent.request')return;
    agentCalls.push(msg.payload.method);
    const ok=msg.payload.method==='workspace/context';
    socket.send(envelope('agent.response',{ok,result:ok?{workspaceRoot:root,rules:[]}:undefined},msg.requestId));
  });
  socket.send(envelope('agent.hello',{deviceId:pairing.deviceId,agent:{
    deviceKey:pairing.deviceKey,workspaceRoot:root,os:'windows',arch:'x64',version:'fixture',
    capabilities:['remote-workspace/v1','client-paths/v1','workspace/context'],
  }}));
  await until(()=>acknowledged,'device ready');
  return socket;
}

try {
  const a=await pair(0),b=await pair(0),c=await pair(1);
  await device(a,'D:/first');await device(b,'D:/second');
  // Connect observer first. Older approval dispatch chose the first client for
  // this user, which would have sent a request to the wrong device.
  const secondary=await desktop(b),peer=await desktop(c);
  let owner=await desktop(a);
  const sourceId=(await owner.request('conversation.create',{permissionMode:'auto'})).thread.id;
  const send=(ui,threadId,text,id=randomUUID())=>ui.request('conversation.turn.create',{threadId,input:[{type:'text',text}],...(id?{clientMessageId:id}:{})});
  const act=(ui,action,details={})=>ui.request('history.action',{threadId:'',action,...details});
  const observe=(ui,id=sourceId)=>act(ui,'observe',{sourceId:id});
  const ready=async(ui,id,count)=>until(async()=>{
    const view=await observe(ui,id);
    return view.turns.length===count&&!view.source.active?view:undefined;
  },'saved history');
  const preview=(ui,view,mode,threadId='',at=1)=>act(ui,'preview',{sourceId:view.source.id,threadId,mode,version:view.version,turnId:view.turns[at].id});
  const requestFor=(plan,threadId='',extra={})=>({threadId,token:plan.token,requestId:randomUUID(),...extra});
  const apply=(ui,plan,threadId='',extra={})=>act(ui,'apply',requestFor(plan,threadId,extra));
  const context=async(ui,threadId)=>(await act(ui,'context',{threadId})).links;
  await send(owner,sourceId,'SOURCE_ONLY first');await ready(owner,sourceId,1);
  await send(owner,sourceId,'SOURCE_ONLY second');
  const source=await ready(owner,sourceId,2);
  assert(!/NO_TOOL_REPLAY|NO_APPROVAL_REPLAY|platform-message|Platform file output/.test(JSON.stringify(source)));
  assert.equal((await act(peer,'list')).items.length,0);
  assert.equal((await act(peer,'search',{query:'SOURCE_ONLY'})).total,0);
  await assert.rejects(observe(peer),/HISTORY_SOURCE_UNAVAILABLE/);
  const hits=await act(secondary,'search',{query:'source_only second'});
  assert.equal(hits.items.length,1);
  const located=await act(secondary,'observe',{sourceId,at:hits.items[0].turnId,version:hits.items[0].version});
  assert.equal(located.turns.at(-1).number,2);
  assert.equal(located.source.local,false);
  await assert.rejects(preview(secondary,located,'branch'),/HISTORY_HANDOFF_REQUIRED/);
  const handoff=await preview(secondary,located,'handoff');
  assert.equal(handoff.target.deviceId,b.deviceId);
  assert.equal(handoff.target.directory,'D:/second');
  assert(!JSON.stringify(handoff).includes(a.deviceKey));
  const request=requestFor(handoff);
  await assert.rejects(act(owner,'apply',request),/HISTORY_PREVIEW_EXPIRED/);
  const {threadId:local}=await act(secondary,'apply',request);
  assert.notEqual(local,sourceId);
  assert.equal((await act(secondary,'apply',request)).threadId,local);
  assert.equal((await observe(secondary,local)).turns.length,0);
  assert.equal((await secondary.request('conversation.read',{threadId:local,includeTurns:true})).permissionMode,'ask');
  await assert.rejects(send(secondary,sourceId,'wrong device'),/REMOTE_WORKSPACE_CHANGED|another device/);
  const firstMessage=randomUUID();
  await send(secondary,local,'new request',firstMessage);
  let saved=await ready(secondary,local,1);
  assert.equal(saved.turns[0].messages.at(-1).text,'Context blocks 1');
  assert.equal(saved.turns[0].messages[0].text,'new request');
  assert.equal((await context(secondary,local))[0].status,'sent');
  await send(secondary,local,'new request',firstMessage);
  await send(secondary,local,'another request');
  saved=await ready(secondary,local,2);
  assert.equal(saved.turns[1].messages.at(-1).text,'Context blocks 0');
  assert.equal((await observe(owner)).turns.length,2);
  const rollback=await preview(owner,source,'rollback',sourceId);
  assert.equal(rollback.kept,1);assert.equal(rollback.excluded,1);
  assert(!JSON.stringify(rollback.turns).includes('second'));
  const {threadId:reverted}=await apply(owner,rollback,sourceId);
  assert.equal((await observe(owner,reverted)).turns.length,0);
  await send(owner,reverted,'legacy',null);
  assert.equal((await ready(owner,reverted,1)).turns[0].messages.at(-1).text,'Context blocks 1');
  const compact=await preview(owner,source,'compact',sourceId);
  assert(compact.outline.includes('second'));
  await assert.rejects(apply(owner,compact,sourceId,{outline:''}),/HISTORY_OUTLINE_INVALID/);
  const {threadId:summary}=await apply(owner,compact,sourceId,{outline:'I edited this summary'});
  const branch=await preview(owner,source,'branch',sourceId,0);
  const branchRequest=requestFor(branch,sourceId);
  const {threadId:branched}=await act(owner,'apply',branchRequest);
  await close(owner.socket);
  owner=await desktop(a);
  assert.equal((await act(owner,'apply',branchRequest)).threadId,branched);
  assert.equal((await context(owner,branched))[0].turnNumber,1);
  const quote=await preview(secondary,located,'quote',local);
  await apply(secondary,quote,local);
  assert.equal((await context(secondary,local))[1].status,'pending');
  await owner.request('conversation.permissions.set',{threadId:sourceId,permissionMode:'ask'});
  assert.equal((await context(secondary,local))[1].status,'expired');
  await assert.rejects(send(secondary,local,'do not deliver'),/HISTORY_REFERENCE_EXPIRED/);
  await assert.rejects(send(owner,summary,'do not deliver'),/HISTORY_REFERENCE_EXPIRED/);
  await act(secondary,'clear',{threadId:local,linkId:(await context(secondary,local))[1].id});
  await send(secondary,local,'no more quote');
  assert.equal((await ready(secondary,local,3)).turns.at(-1).messages.at(-1).text,'Context blocks 0');
  const source2=await observe(owner);
  const renewed=await preview(secondary,source2,'quote',local);
  await apply(secondary,renewed,local);
  const waiting=(await owner.request('conversation.create',{permissionMode:'ask'})).thread.id;
  await send(owner,waiting,'WAIT_FOR_INPUT');
  await until(()=>owner.events.some(event=>event.type==='approval.request'),'original device receives approval');
  assert((await observe(secondary,waiting)).source.waitingForApproval);
  assert(!secondary.events.some(event=>event.type==='approval.request'));
  await owner.request('conversation.delete',{threadId:sourceId});
  assert.equal((await context(secondary,local)).at(-1).status,'expired');
  await assert.rejects(observe(secondary),/HISTORY_SOURCE_UNAVAILABLE/);
  await close(owner.socket);
  await delay(140);
  assert(!secondary.events.some(event=>event.type==='approval.request'));
  assert(agentCalls.every(v=>v==='workspace/context'));
  console.log('PASS history TLS · owner isolation, search, handoff, read-only approval, branch, rollback, summarize, quote, permission, deletion, legacy, reconnect, one-shot context');
}finally{
  for(const socket of sockets)socket.terminate();
  await fixture.close();
}
