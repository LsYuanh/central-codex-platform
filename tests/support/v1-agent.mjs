// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// A loopback peer for the compiled Agent. No stored pairing, desktop account or model.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp,mkdir } from 'node:fs/promises';
import { resolve,join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { createEnvelope } from '@central-codex-spike/agentrpc-types';

export async function startV1Agent({workspaceRoot,env={}}={}) {
  const output=await mkdtemp(resolve('target','v1-agent-'));
  const root=resolve(workspaceRoot??join(output,'workspace'));
  await mkdir(root,{recursive:true});
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  const deviceId='default-device',threadId='v1-thread',userId='v1-user';
  const url='ws://127.0.0.1:'+server.address().port+'/ws/agent';
  const exe=process.env.AGENT_SMOKE_BINARY??resolve('target','debug',process.platform==='win32'?'local-agent.exe':'local-agent');
  const agent=spawn(exe,['--workspace-root',root,'--gateway-url',url],{windowsHide:true,stdio:['pipe','ignore','pipe'],
    env:{...process.env,LOCALAPPDATA:output,XDG_DATA_HOME:output,APPDATA:output,HOME:output,YUANZHOU_WORKBENCH_DATA_DIR:join(output,'state'),...env}});
  let log='';
  const peer = createV1AgentPeer({deviceId,threadId,userId,diagnostic:()=>log});
  agent.stderr.on('data',chunk=>{log=(log+chunk.toString()).slice(-2000);});
  agent.on('error',peer.failed);
  agent.on('exit',code=>peer.failed(Error('Test Agent exited '+code+' '+log)));
  server.on('connection',peer.accept);
  async function close(){
    for (const s of server.clients) s.terminate();
    server.close();
    if(agent.exitCode===null && agent.signalCode===null && agent.pid){
      const stopped=once(agent,'exit');agent.kill();await stopped;
    }
  }
  try{await peer.waitReady();}catch(err){await close();throw err;}
  return Object.assign(peer,{root,output,close,pid:agent.pid});
}

// Shared by the standalone Agent and the Agent launched by the isolated Tauri
// harness. In native mode no second Agent is spawned by the test driver.
export function createV1AgentPeer({userId,deviceId,threadId,diagnostic=()=>''}) {
  const pending=new Map();
  let socket,hello,report,binding;
  let ready=Promise.withResolvers();
  function fail(s) {
    for (const [id,entry] of pending) if (entry.socket===s) {
      entry.reject(Error('AGENT_DISCONNECTED')); pending.delete(id);
    }
  }
  function accept(s){
    socket=s;
    s.on('error',()=>fail(s));
    s.on('close',()=>fail(s));
    s.on('message',raw=>{
      if(socket!==s)return;
      const m=JSON.parse(raw.toString());
      if(m.type==='agent.hello'){
        hello=m.payload.agent;
        binding={userId,deviceId,workspaceRoot:hello.workspaceRoot,deviceKey:hello.deviceKey,policy:'remote-workspace/v1'};
        s.send(JSON.stringify(createEnvelope('agent.hello_ack',{accepted:true,server:'loopback',capabilities:['catalog/v1'],heartbeatIntervalMs:10000})));
      }
      if(m.type==='agent.capabilities'){report=m.payload;ready.resolve();}
      if(m.type==='agent.response'){
        const entry=pending.get(m.requestId);
        if(entry?.socket!==s)return;
        const {ok,result,error,errorCode}=m.payload;
        if (ok) entry.resolve(result); else entry.reject(Object.assign(Error(errorCode+': '+error),{code:errorCode,result}));
        pending.delete(m.requestId);
      }
    });
  }
  const waitReady=async()=>{
    const timer=setTimeout(()=>ready.reject(Error('Agent handshake timed out '+diagnostic())),18000);
    try { await ready.promise; } finally { clearTimeout(timer); }
  };
  const ownerFor=tid=>JSON.stringify([userId,deviceId,binding.deviceKey,tid]);
  async function call(family,action,params={},options={}){
    const tid=options.threadId??threadId;
    const id=randomUUID(), op=options.operationId??randomUUID();
    const data={family,action,params,operationId:op,__threadId:tid,__sessionOwner:ownerFor(tid),__remoteWorkspace:binding,...options.override};
    const payload={method:'workbench/action',params:data,operationId:op,idempotencyKey:op};
    const s=socket;
    const gate=Promise.withResolvers();
    pending.set(id,{...gate,socket:s});
    const abort=()=>{if(s.readyState===1)s.send(JSON.stringify(createEnvelope('job.cancel',{reason:'test'},{requestId:id})));};
    const timer=setTimeout(()=>{abort();gate.reject(Error('Agent timeout '+family+'.'+action));},options.timeoutMs??30000);
    try {
      s.send(JSON.stringify(createEnvelope('agent.request',payload,{requestId:id,taskId:tid})));
      options.signal?.addEventListener('abort',abort,{once:true});
      if(options.signal?.aborted)abort();
      return await gate.promise;
    }finally{pending.delete(id);clearTimeout(timer);options.signal?.removeEventListener('abort',abort);}
  }
  return {call,accept,failed:error=>ready.reject(error),waitReady,deviceId,threadId,userId,get report(){return report;},get hello(){return hello;},get owner(){return ownerFor(threadId);},
    async disconnect(){ready=Promise.withResolvers();socket.close();await waitReady();}};
}
