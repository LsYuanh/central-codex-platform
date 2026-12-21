// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// The only upstream here is a disposable local HTTP responder. No configuration
// file is read and all account identifiers and token payloads are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {ModelCredentialBroker} from '../../services/central-gateway/dist/model-credential-broker.js';

const grant=(account='sample',exp=Date.now()+120_000)=>({tokens:{
  access_token:'local.'+Buffer.from(JSON.stringify({exp:exp/1000})).toString('base64url')+'.fixture',
  account_id:account,
}});
async function setup(t){
  const received=[],revoked=[];
  const provider=http.createServer(async(req,res)=>{
    let text='';for await(const data of req)text+=data;
    received.push({account:req.headers['chatgpt-account-id'],path:req.url});
    if(text&&JSON.parse(text).stream){
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.write('data: {"type":"response.created"}\n\n');
      return;
    }
    res.writeHead(200,{'content-type':'application/json'});
    res.end(req.method==='GET'?JSON.stringify({models:[{slug:'demo',display_name:'Demo',visibility:'list',supported_reasoning_levels:[]}]}):'{}');
  });
  provider.listen(0,'127.0.0.1');await once(provider,'listening');
  const config={version:1,users:{owner:{providerId:'fake',enabled:true}},providers:{
    fake:{id:'fake',kind:'chatgpt',credentialFile:resolve('target/model-test-in-memory'),baseUrl:'http://127.0.0.1:'+provider.address().port+'/backend-api/codex'},
  }};
  const state={value:grant(),refresh:async()=>({})};
  const broker=await ModelCredentialBroker.start({configFile:resolve('target/test-model-config-in-memory'),allowLoopbackTestProviders:true,
    refreshProxy:()=>state.refresh(),onRevoke:user=>revoked.push(user),
    memorySource:{readConfig:()=>config,readCredential:()=>state.value}});
  t.after(async()=>{await broker.close();provider.closeAllConnections();await new Promise(done=>provider.close(done));});
  function request(token,{catalog=false,stream=false}={}){
    return new Promise((resolve,reject)=>{
      const req=http.request(broker.url+(catalog?'/v1/models?client_version=0.177.4':'/v1/responses'),{
        method:catalog?'GET':'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},agent:false,
      },response=>{
        if(stream){resolve(response);return;}
        let text='';response.on('data',chunk=>text+=chunk);
        response.on('error',reject);response.on('end',()=>resolve({status:response.statusCode,text}));
      });
      req.setTimeout(3200,()=>req.destroy(Error('fixture timeout')));
      req.on('error',reject);req.end(catalog?undefined:JSON.stringify({model:'demo',input:[],stream}));
    });
  }
  return {broker,received,revoked,state,request,config};
}

for(const catalog of [false,true])test('proxy lookup cannot dispatch a stale '+(catalog?'catalog credential':'model credential'),async t=>{
  const {broker,state,request,received}=await setup(t);
  const {token}=broker.createLease('owner');
  state.refresh=async()=>{state.value=grant('changed');return {};};
  const response=await request(token,{catalog});
  assert.equal(received.length,0);
  assert(response.status>=400);
});

test('account replacement at the same path invalidates stored Worker and model catalog identity',async t=>{
  const {broker,state,request,received,revoked}=await setup(t);
  const {token}=broker.createLease('owner');
  const oldRevision=broker.revision?.('owner');
  state.value=grant('replacement');
  broker.reload();
  assert.deepEqual(revoked,['owner']);
  assert.equal((await request(token)).status,401);
  assert.equal(received.length,0);
  assert.notEqual(oldRevision,broker.revision('owner'));
  assert.equal((await request(broker.createLease('owner').token)).status,200);
  assert.equal(received[0].account,'replacement');
});

test('expiration stops an active stream and does not silently use another account',async t=>{
  const {broker,state,request,received}=await setup(t);
  state.value=grant('sample',Date.now()+850);
  const {token}=broker.createLease('owner');
  const response=await request(token,{stream:true});
  response.on('error',()=>{});response.resume();
  await once(response,'data');
  const result=await new Promise(resolve=>{
    const timer=setTimeout(()=>resolve('still open'),1800);
    response.once('close',()=>{clearTimeout(timer);resolve('closed');});
  });
  assert.equal(result,'closed');
  assert.equal(broker.status('owner').status,'expired');
  assert.equal((await request(token)).status,401);
  state.value=grant('sample');
  assert.equal((await request(token)).status,200);
  assert.equal(received.length,2);
});

test('the number of valid bindings does not impose a product quota',async t=>{
  const {broker,config}=await setup(t);
  for(let i=0;i<10_001;i++)config.users['fixture-'+i]={providerId:'fake',enabled:true};
  assert.equal(broker.status('owner').status,'ready');
});
