// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// TLS on loopback. Only generated test identities, a scripted Worker and a
// synthetic versioned picture are used. No external provider or local files.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocket} from 'ws';
import {basicWorker,startV1Tls} from '../support/v1-tls.mjs';

const worker=basicWorker.replace("const threads=new Map();","const threads=new Map(),actual=[];")
  .replace("if(q.method==='thread/list')",String.raw`
    if(q.method==='model/list')result={
      actual,
      data:p.cursor?[{id:'wire-id',model:'last-wire',inputModalities:['text','image'],supportedReasoningEfforts:[{reasoningEffort:'high'}],serviceTiers:[{id:'fast'}]}]
        :Array.from({length:100},(_,i)=>({id:'model-'+i,model:'model-'+i,inputModalities:['text'],isDefault:i===0})),
      nextCursor:p.cursor?null:'page-2',
    };
    if(q.method==='thread/list')`)
  .replace("if(q.method==='turn/start') {",String.raw`if(q.method==='turn/start') {
    const inline=p.input.filter(item=>item.type==='image');
    actual.push({model:p.model,effort:p.effort,tier:p.serviceTierForTurn,mode:p.collaborationMode?.settings?.model,inline:inline.map(v=>v.url)});
  `)
  .replace("const done={...turn,status:'completed',items:[item]};",String.raw`
    const bad=p.input[0].text==='provider rejection';
    const done={...turn,status:bad?'failed':'completed',items:[item],
      ...(bad?{error:{message:'MODEL_PROVIDER_HTTP_400_INPUT_INVALID'}}:{})};`);
const fixture=await startV1Tls({worker});
const png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJ0lEQVR4nO3NMQ0AAAwDoPpXVllVsWMJGCA9FoFAIBAIBAKBQPAlGGDXYIj+Um+RAAAAAElFTkSuQmCC';
const ref={id:randomUUID(),name:'reference.png',kind:'image',mimeType:'image/png',path:'D:/qa/reference.png',
  version:'v1',source:'localFile',bytes:Buffer.from(png,'base64').length};
const until=async fn=>{for(let i=0;i<80;i++){if(await fn())return;await delay(80);}throw Error('fixture timeout');};
const sockets=[],events=[],deviceCalls=[],waiting=new Map();
let ready=false,changed=false;
try{
  const pairing=await fixture.request('/auth/device/pair',{code:await fixture.issue(0),name:'Model QA'});
  async function connect(suffix,handle){
    const socket=new WebSocket(fixture.gateway+suffix,{ca:fixture.ca,headers:{Authorization:'Bearer '+pairing.deviceToken}});
    sockets.push(socket);socket.on('message',raw=>handle(JSON.parse(String(raw))));
    await once(socket,'open');return socket;
  }
  const envelope=(type,payload,requestId)=>JSON.stringify({protocol:'agentrpc',version:1,type,payload,requestId,timestamp:new Date().toISOString(),nonce:randomUUID()});
  const agent=await connect('/agent',message=>{
    if(message.type==='agent.hello_ack')ready=true;
    if(message.type!=='agent.request')return;
    const method=message.payload.method;deviceCalls.push(method);
    const result={
      'workspace/context':{workspaceRoot:'D:/qa',rules:[]},'file/stat':ref,
      'file/read_image':{transferId:'qa',version:changed?'other':ref.version,mimeType:ref.mimeType,totalBytes:ref.bytes},
      'file/read_chunk':{transferId:'qa',offset:0,sequence:0,totalBytes:ref.bytes,data:png,done:true},
      'file/close_transfer':{},
    }[method];
    agent.send(envelope('agent.response',{ok:!!result,result},message.requestId));
  });
  agent.send(envelope('agent.hello',{deviceId:pairing.deviceId,agent:{deviceKey:pairing.deviceKey,
    workspaceRoot:'D:/qa',os:'windows',arch:'x64',version:'fixture',capabilities:['remote-workspace/v1','client-paths/v1','attachments/v1',
      'workspace/context','file/stat','file/read_image','file/read_chunk','file/close_transfer']}}));
  await until(()=>ready);
  const ui=await connect('',msg=>{if(msg.type==='response')waiting.get(msg.requestId)?.(msg);else events.push(msg);});
  const request=(operation,payload={})=>new Promise((resolve,reject)=>{
    const requestId=randomUUID();
    const timer=setTimeout(()=>reject(Error('timeout '+operation)),6000);
    waiting.set(requestId,msg=>{clearTimeout(timer);waiting.delete(requestId);if(msg.ok)resolve(msg.data);else reject(Error(msg.error));});
    ui.send(JSON.stringify({type:'request',operation,payload,requestId}));
  });
  await request('session.initialize',{clientInfo:{name:'model-fixture',version:'1'},capabilities:{}});
  const threadId=(await request('conversation.create',{model:'last-wire',permissionMode:'ask'})).thread.id;
  const turn=(fields={})=>request('conversation.turn.create',{threadId,clientMessageId:randomUUID(),input:[{type:'text',text:'test'}],...fields});
  const mode={mode:'default',settings:{model:'last-wire',reasoning_effort:'high',developer_instructions:null}};
  await assert.rejects(turn({model:'different',collaborationMode:mode}),/MODEL_SELECTION_CONFLICT/);
  await assert.rejects(turn({modelProvider:'untrusted'}),/MODEL_PROVIDER_OVERRIDE_DENIED/);
  await assert.rejects(turn({model:'missing'}),/MODEL_SELECTION_UNAVAILABLE/);
  await assert.rejects(turn({model:'last-wire',effort:'low'}),/MODEL_EFFORT_UNSUPPORTED/);
  await assert.rejects(turn({model:'last-wire',serviceTierForTurn:'expedited'}),/MODEL_TIER_UNSUPPORTED/);
  await assert.rejects(turn({model:'model-0',attachments:[ref]}),/MODEL_IMAGE_UNSUPPORTED/);
  changed=true;
  await assert.rejects(turn({model:'last-wire',attachments:[ref]}),/ATTACHMENT_SOURCE_CHANGED/);
  changed=false;
  assert.equal((await request('model.list')).actual.length,0);
  const clientMessageId=randomUUID();
  const send={clientMessageId,model:'last-wire',effort:'high',serviceTierForTurn:'fast',collaborationMode:mode,
    input:[{type:'text',text:'provider rejection'}],attachments:[ref]};
  const result=await turn(send);
  assert.equal(result.submission.attachments[0].transfer,'uploaded');
  assert.equal((await turn(send)).turn.id,result.turn.id);
  await until(()=>events.some(e=>e.name==='attachment/state'&&e.data.submissions.some(s=>s.clientMessageId===clientMessageId&&s.attachments[0]?.providerStatus==='rejected')));
  const history=await request('conversation.read',{threadId,includeTurns:true});
  const accepted=history.attachmentSubmissions.find(entry=>entry.clientMessageId===clientMessageId);
  assert.equal(accepted.attachments[0].providerStatus,'rejected');
  assert(!JSON.stringify(accepted).includes('base64'));
  assert.deepEqual((await request('model.list')).actual,[{model:'last-wire',effort:'high',tier:'fast',mode:'last-wire',inline:['data:image/png;base64,'+png]}]);
  assert.equal(deviceCalls.filter(method=>method==='file/read_image').length,deviceCalls.filter(method=>method==='file/close_transfer').length);
  console.log('PASS model TLS · catalog page 2, conflicting settings, grant boundary, input modality, service tier, version pin, inline image, no replay, provider rejection');
}finally{
  for(const socket of sockets)socket.terminate();
  await fixture.close();
}
