// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Isolated TLS upstream and two CONNECT proxies: no VPN settings or real model calls.
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import {webcrypto} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import 'reflect-metadata';
import {X509CertificateGenerator,SubjectAlternativeNameExtension,BasicConstraintsExtension} from '@peculiar/x509';
import {ModelCredentialBroker} from '../../services/central-gateway/dist/model-credential-broker.js';
import {ModelProxyRefresher} from '../../services/central-gateway/dist/model-proxy.js';

const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',r));
const close=s=>new Promise(r=>s.close(r));
const keys=await webcrypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
const cert=await X509CertificateGenerator.createSelfSigned({serialNumber:'03',name:'CN=chatgpt.com',keys,signingAlgorithm:{name:'ECDSA',hash:'SHA-256'},notBefore:new Date(Date.now()-60000),notAfter:new Date(Date.now()+3600000),extensions:[new BasicConstraintsExtension(true,0,true),new SubjectAlternativeNameExtension([{type:'dns',value:'chatgpt.com'}])]},webcrypto);
const key=Buffer.from(await webcrypto.subtle.exportKey('pkcs8',keys.privateKey));
const defaults=tls.getCACertificates();tls.setDefaultCACertificates([...defaults,cert.toString('pem')]);
const sockets=new Set(),seen=[],connects=[0,0],held=[];
const track=s=>{sockets.add(s);s.on('error',()=>{});s.on('close',()=>sockets.delete(s));};
let hold=false,broker,lookupError,skipReply=false,lookupCount=0,current={},lastLookup;
const upstream=https.createServer({cert:cert.toString('pem'),key:'-----BEGIN PRIVATE KEY-----\n'+key.toString('base64')+'\n-----END PRIVATE KEY-----'},async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;seen.push({url:req.url,body});
  if(req.url.includes('/models')){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({models:[{slug:'fixture',display_name:'Fixture',visibility:'list',supported_reasoning_levels:[]}]}));return;}
  if(req.url.includes('/images/')){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({created:1,data:[{b64_json:Buffer.from([137,80,78,71,13,10,26,10]).toString('base64')}]}));return;}
  res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"type":"response.created"}\n\n');
  if(hold)held.push(res);else res.end('data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
});
upstream.on('connection',track);await listen(upstream);
// Route only the test's explicit direct connection to its local TLS fixture.
// Production endpoint validation and TLS hostname checks remain intact.
const originalRequest=https.request;
https.request=function(url,options,...args){
  assert.equal(url.hostname,'chatgpt.com');
  if(!options.agent.options.proxyEnv.HTTPS_PROXY){
    const local=new URL(url);local.hostname='127.0.0.1';local.port=String(upstream.address().port);
    return originalRequest.call(this,local,{...options,servername:'chatgpt.com'},...args);
  }
  return originalRequest.call(this,url,options,...args);
};
const proxies=[0,1].map(i=>{
  const proxy=http.createServer();proxy.on('connection',track);
  proxy.on('connect',(req,socket,head)=>{
    connects[i]++;assert.equal(req.url,'chatgpt.com:443');
    assert.equal(req.headers.authorization,undefined);
    const remote=net.connect(upstream.address().port,'127.0.0.1',()=>{socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)remote.write(head);socket.pipe(remote);remote.pipe(socket);});
    track(remote);socket.on('close',()=>remote.destroy());remote.on('close',()=>socket.destroy());
  });return proxy;
});
await Promise.all(proxies.map(listen));
const routes=proxies.map(p=>({httpsProxy:`http://127.0.0.1:${p.address().port}`}));current=routes[0];
const refresh=new ModelProxyRefresher(id=>{lastLookup=id;lookupCount++;if(!skipReply)queueMicrotask(()=>refresh.accept(id,current,lookupError));},150);
const root=mkdtempSync(join(tmpdir(),'model-proxy-switch-'));
const token='e30.'+Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')+'.synthetic';
const config={version:1,users:{fixture:{providerId:'chat',enabled:true}},providers:{chat:{id:'chat',kind:'chatgpt',credentialFile:join(root,'credential.memory')}}};
try{
  broker=await ModelCredentialBroker.start({configFile:join(root,'binding.memory'),memorySource:{readConfig:()=>config,readCredential:()=>({tokens:{access_token:token,account_id:'fixture'}})},proxy:routes[0],refreshProxy:()=>refresh.refresh(),proxyStatus:()=>refresh.status()});
  const lease=broker.createLease('fixture');
  const request=()=>fetch(broker.url+'/v1/responses',{method:'POST',headers:{authorization:'Bearer '+lease.token,'content-type':'application/json'},body:'{"stream":true}',signal:AbortSignal.timeout(3000)});
  const success=async()=>{const r=await request();assert.equal(r.status,200,await (r.status!==200?r.text():Promise.resolve('')));assert.match(await r.text(),/response.completed/);};
  await success();assert.deepEqual(connects,[1,0]);
  hold=true;const streaming=await request();const reader=streaming.body.getReader();await reader.read();hold=false;
  current=routes[1];await success();assert.deepEqual(connects,[2,1]);
  held.pop().end('data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
  let oldStream='';for(;;){const r=await reader.read();if(r.done)break;oldStream+=Buffer.from(r.value).toString();}assert.match(oldStream,/response.completed/);
  current={};await success();assert.deepEqual(connects,[2,1]); // System proxy disabled / TUN routing.
  current=routes[0];await success();assert.deepEqual(connects,[3,1]);
  for(const code of ['MODEL_PROXY_SYSTEM_UNAVAILABLE','PRIVATE_DIAGNOSTIC']){
    const before=seen.length;lookupError=code;const r=await request();assert.equal(r.status,503);const text=await r.text();assert.match(text,/MODEL_PROXY_/);assert(!text.includes('PRIVATE_DIAGNOSTIC'));assert.equal(seen.length,before);
  }
  lookupError=undefined;skipReply=true;
  const before=seen.length;let r=await request();assert.equal(r.status,503);assert.match(await r.text(),/MODEL_PROXY_REFRESH_TIMEOUT/);assert.equal(seen.length,before);
  skipReply=false;current=routes[1];await success();
  // Cancelling one lease while discovery is pending must not cancel another waiter.
  skipReply=true;const cancelledLease=broker.createLease('fixture'),lookupsBefore=lookupCount,upstreamBefore=seen.length;
  const cancelledRequest=fetch(broker.url+'/v1/responses',{method:'POST',headers:{authorization:'Bearer '+cancelledLease.token,'content-type':'application/json'},body:'{}'});
  const otherRequest=request();
  const lookupDeadline=Date.now()+1000;while(lookupCount===lookupsBefore&&Date.now()<lookupDeadline)await new Promise(r=>setTimeout(r,1));
  assert.equal(lookupCount,lookupsBefore+1);await new Promise(r=>setTimeout(r,15));cancelledLease.release();
  const cancelled=await cancelledRequest;assert.equal(cancelled.status,503);assert.match(await cancelled.text(),/MODEL_REQUEST_CANCELLED/);
  refresh.accept(lastLookup,current);skipReply=false;
  const other=await otherRequest;assert.equal(other.status,200);await other.text();assert.equal(seen.length,upstreamBefore+1);
  const aBefore=connects[0],bBefore=connects[1];
  r=await fetch(broker.url+'/v1/models?client_version=0.163.0',{headers:{authorization:'Bearer '+lease.token}});assert.equal(r.status,200);await r.text();
  await broker.verifyCatalog('fixture','0.163.0');
  r=await fetch(broker.url+'/v1/images/generations',{method:'POST',headers:{authorization:'Bearer '+lease.token,'content-type':'application/json'},body:'{"model":"gpt-image-2","prompt":"fixture"}'});assert.equal(r.status,200);await r.text();
  assert.equal(connects[0],aBefore);assert.equal(connects[1],bBefore+3);
  await close(proxies[0]);current=routes[0];const requestsBefore=seen.length;
  r=await request();assert.equal(r.status,502);assert.match(await r.text(),/CONNECTION_REFUSED/);assert.equal(seen.length,requestsBefore);
  current=routes[1];await success();assert.equal(seen.length,requestsBefore+1);
  assert.equal(broker.networkStatus.state,'ready');assert(lookupCount>=13);
  console.log(JSON.stringify({passed:true,checks:['same-lease-proxy-a-to-b','existing-stream-survives','proxy-to-direct-and-back','discovery-failure-no-stale-or-direct-fallback','bounded-timeout-and-recovery','cancelled-waiter-does-not-cancel-others','all-model-routes-refresh','outage-no-replay-and-next-request-recovers'],realModelCalled:false}));
}finally{https.request=originalRequest;refresh.close();await broker?.close();for(const s of sockets)s.destroy();await Promise.all([...proxies,upstream].map(close));tls.setDefaultCACertificates(defaults);}
