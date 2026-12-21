// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Real loopback sockets, in-memory synthetic bindings. No model or device credentials.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import http from 'node:http';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {ModelCredentialBroker} from '../../services/central-gateway/dist/model-credential-broker.js';
import {providerErrorCategory, transientConnectError} from '../../services/central-gateway/dist/model-stream-policy.js';
import {explainRuntimeError} from '../../services/central-gateway/dist/remote-workspace.js';

const first='data: {"type":"response.created"}\n\n';
const tool='data: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"fixture-call","name":"fixture","arguments":"{}"}}\n\n';
const terminal='data: {"type":"response.completed","response":{"status":"completed"}}\n\n';
const secret='NOT_FOR_DIAGNOSTICS';
const loopback='127.0.0.1';

async function setup(t,{refuse=false,timeoutMs=3000,onRetry}={}) {
  const audit=[],posts=[];
  const server=http.createServer(async(req,res)=>{
    let raw='';
    for await(const bytes of req)raw+=bytes;
    const {mode}=JSON.parse(raw);
    posts.push(mode);
    if(mode==='reset'){req.socket.destroy();return;}
    if(mode==='busy'){res.writeHead(503);res.end(secret);return;}
    if(mode==='denied'){res.writeHead(429);res.end(secret);return;}
    res.writeHead(200,{'content-type':'text/event-stream','x-request-id':secret});
    if(mode==='rejected'){
      res.end('event: error\ndata: {"type":"error","error":{"code":"rate_limit_exceeded","message":"'+secret+'"}}\n\n');return;
    }
    res.write(first);
    if(mode==='stall')return;
    if(mode==='midstream'||mode==='truncated'||mode==='after-tool'){
      if(mode==='after-tool')res.write(tool);
      await delay(50);
      if(mode!=='truncated')res.write('data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"'+secret+'"}}}\n\n');
      res.end();return;
    }
    res.end(terminal);
  });
  server.listen(0,loopback);await once(server,'listening');
  const port=server.address().port;
  if(refuse)await new Promise(done=>server.close(done));
  const config={version:1,users:{user:{providerId:'fixture',enabled:true}},providers:{fixture:{
    id:'fixture',kind:'api-key',credentialFile:resolve('target/fixture-key'),baseUrl:'http://'+loopback+':'+port+'/v1'}}};
  const broker=await ModelCredentialBroker.start({
    allowLoopbackTestProviders:true,timeoutMs,maxConcurrentPerUser:1,configFile:resolve('target/fixture-config'),
    memorySource:{readConfig:()=>config,readCredential:()=>({apiKey:secret})},
    audit:e=>{audit.push(e);if(e.action==='model.connect_retry')onRetry?.({listen:()=>server.listen(port,loopback),lease,config});},
  });
  const lease=broker.createLease('user');
  t.after(async()=>{await broker.close();server.closeAllConnections();if(server.listening)await new Promise(done=>server.close(done));});
  const send=(mode='ok',signal)=>fetch(broker.url+'/v1/responses',{method:'POST',headers:{
    authorization:'Bearer '+lease.token,'content-type':'application/json','x-request-id':secret},
    body:JSON.stringify({mode,stream:true}),signal});
  const events=response=>{
    const id=response.headers.get('x-request-id');
    assert.match(id,/^yz-[a-f0-9-]{36}$/);
    assert(!JSON.stringify(audit).includes(secret));
    return audit.filter(e=>e.requestId===id);
  };
  return {audit,posts,send,events};
}

test('a refused connection can recover without sending the POST twice',async t=>{
  const q=await setup(t,{refuse:true,onRetry:({listen})=>listen()});
  const response=await q.send();
  assert.equal(await response.text(),first+terminal);
  const events=q.events(response);
  assert.deepEqual(events.map(e=>[e.action,e.status]),[['model.request','started'],['model.connect_retry','started'],['model.request','succeeded']]);
  assert.equal(events[1].errorCode,'MODEL_PROVIDER_REQUEST_TRANSPORT_FAILED_CONNECTION_REFUSED');
  assert.deepEqual(q.posts,['ok']);
});

test('second refusal is final and the diagnostic matches its audit ID',async t=>{
  const q=await setup(t,{refuse:true});
  const response=await q.send();
  assert.equal(response.status,502);
  assert.equal((await response.json()).error.request_id,response.headers.get('x-request-id'));
  assert.deepEqual(q.events(response).map(e=>e.status),['started','started','failed']);
  assert.deepEqual(q.posts,[]);
});

test('retry holds its slot and rechecks the binding before sending',{timeout:5000},async t=>{
  let notify;
  const retry=new Promise(resolve=>{notify=resolve;});
  const q=await setup(t,{refuse:true,onRetry:({listen,config})=>{listen();notify(config);}});
  const pending=q.send();
  const config=await retry;
  const other=await q.send();
  assert.equal(other.status,429);
  assert.equal((await other.json()).error.code,'MODEL_BROKER_BUSY');
  config.users.user.enabled=false;
  const result=await pending;
  assert(!result.ok);
  assert.notEqual(result.headers.get('x-request-id'),other.headers.get('x-request-id'));
  assert.equal(q.events(result).at(-1).status,'failed');
  assert.deepEqual(q.posts,[]);
});

test('a tool frame already received by the consumer is never replayed after an error',async t=>{
  const q=await setup(t);
  const response=await q.send('after-tool');
  let visible='';
  await assert.rejects(async()=>{
    for await(const chunk of response.body)visible+=Buffer.from(chunk).toString('utf8');
  });
  assert.equal(visible,first+tool);
  assert.deepEqual(q.posts,['after-tool']);
  assert.deepEqual(q.events(response).map(e=>e.status),['started','failed']);
  assert.equal(q.events(response).at(-1).errorCode,'MODEL_PROVIDER_SSE_RESPONSE_FAILED_SERVER');
});

for(const mode of ['deadline','revoked','disconnected'])test(mode+' during backoff prevents dispatch',async t=>{
  const ac=new AbortController();
  const q=await setup(t,{refuse:true,timeoutMs:mode==='deadline'?150:3000,onRetry:({listen,lease})=>{
    listen();
    if(mode==='revoked')lease.release();
    if(mode==='disconnected')ac.abort();
  }});
  if(mode==='disconnected')await assert.rejects(q.send('ok',ac.signal),{name:'AbortError'});
  else {
    const result=await q.send();
    assert.equal((await result.json()).error.code,mode==='deadline'?'MODEL_REQUEST_TIMEOUT':'MODEL_REQUEST_CANCELLED');
  }
  await delay(300);
  assert.equal(q.audit.filter(e=>e.action==='model.connect_retry').length,1);
  assert.equal(q.audit.filter(e=>e.action==='model.request'&&e.status==='failed').length,1);
  assert.deepEqual(q.posts,[]);
});

test('no replay after dispatch including HTTP errors, reset, incomplete stream, SSE error and timeout',async t=>{
  const q=await setup(t,{timeoutMs:700});
  const cases={reset:'REQUEST_TRANSPORT_FAILED_CONNECTION_RESET',busy:'HTTP_503',denied:'RATE_LIMITED',
    rejected:'SSE_ERROR_EVENT_RATE_LIMITED',midstream:'SSE_RESPONSE_FAILED_SERVER',truncated:'SSE_TRUNCATED',stall:'MODEL_REQUEST_TIMEOUT'};
  const ids=new Set();
  for(const [mode,suffix] of Object.entries(cases)){
    const response=await q.send(mode);
    if(response.ok)await assert.rejects(response.text());
    else assert(!(await response.text()).includes(secret));
    const events=q.events(response);
    assert.deepEqual(events.map(e=>e.status),['started','failed']);
    assert.equal(events[1].errorCode,suffix.startsWith('MODEL_')?suffix:'MODEL_PROVIDER_'+suffix);
    ids.add(events[1].requestId);
  }
  assert.equal(ids.size,Object.keys(cases).length);
  assert.deepEqual(q.posts,Object.keys(cases));
  const next=await q.send();
  assert.equal(await next.text(),first+terminal);
  assert.equal(q.events(next).at(-1).status,'succeeded');
});

test('only known codes qualify and recovery hints omit provider text',()=>{
  assert.equal(providerErrorCategory({code:'server_error'}),'_SERVER');
  assert.equal(providerErrorCategory({error:{code:secret,message:'server_error'}}),'');
  assert.equal(providerErrorCategory({response:{error:{code:'context_length_exceeded'}}}),'_CONTEXT_LIMIT');
  for(const code of ['ECONNRESET','EPIPE','ENOTFOUND','ERR_TLS_CERT_ALTNAME_INVALID','ABORT_ERR',secret])
    assert.equal(transientConnectError({code}),false);
  assert.equal(transientConnectError({code:'ECONNREFUSED',errors:[{}]}),false);
  assert.equal(transientConnectError({code:'EAI_AGAIN'}),true);
  const id='yz-2e69a4df-d8b7-438d-b3f8-89bb80e706a6';
  assert(explainRuntimeError('stream disconnected before completion '+id).includes(id));
  assert(!explainRuntimeError('MODEL_PROVIDER_SSE_ERROR_EVENT_'+secret).includes(secret));
  for(const message of ['stream disconnected before completion: error decoding response body','MODEL_PROVIDER_SSE_ERROR_EVENT_RATE_LIMITED']){
    const text=explainRuntimeError(message+' '+secret);
    assert.match(text,/不会自动重发/);assert.match(text,/核对工具回执/);assert(!text.includes(secret));
  }
});
