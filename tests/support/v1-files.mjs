// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Real AgentRPC inspect/read, but no path to an actual editor, shell, or
// file manager. Both browser and Tauri use this same loopback boundary.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdir,mkdtemp} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {WebSocketServer} from 'ws';
import {startV1Desktop} from './v1-desktop.mjs';
import {createV1AgentPeer,startV1Agent} from './v1-agent.mjs';

export async function filesFixture({native,language}){
  await mkdir('target',{recursive:true});
  const output=await mkdtemp(resolve('target/v1-files-'));
  const root=join(output,'workspace');
  await mkdir(root);
  const agent=native?createV1AgentPeer({userId:'file-owner',threadId:'file-thread',deviceId:'file-device'}):
    await startV1Agent({workspaceRoot:root});
  const {userId,deviceId,threadId}=agent;
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  const project={id:'fixture',name:'File project',revision:1,folders:[root]};
  const thread={id:threadId,name:'QA',clientProject:project,updatedAt:1760223344,turns:[]};
  let ui,desktop,online=true,generation=1,readGate,openGate;
  const calls=[],launches=[],errors=[];
  const revision=()=>'fixture-'+generation;
  const send=(socket,msg)=>{if(socket.readyState===1)socket.send(JSON.stringify(msg));};
  const status=(value,key=agent.hello?.deviceKey)=>{
    online=value;generation++;
    send(ui,{type:'device.status',deviceId,agent:online?'online':'offline',
      ...(online?{agentInfo:{deviceKey:key}}:{}),capabilityRevision:revision()});
  };
  async function handle(socket,{operation,payload:p={}}){
    switch(operation){
      case 'session.initialize':
        ui=socket;
        await agent.waitReady();
        send(ui,{type:'gateway.ready',deviceId,agent:online?'online':'offline'});
        return {platformCapabilities:{catalog:{revision:revision()},projects:true}};
      case 'model.list':return {data:[]};
      case 'project.list':return {projects:[project]};
      case 'conversation.list':return {data:p.archived?[]:[thread],nextCursor:null};
      case 'conversation.read':
      case 'conversation.resume':return {thread};
      case 'capability.list':return {revision:revision(),generation,capabilities:[{id:'files',version:1,
        operations:online?['inspect','read','open','reveal']:[],state:online?'ready':'unavailable',
        reason:online?undefined:'AGENT_OFFLINE',executionTarget:'client',implementation:'native'}]};
      case 'workbench.action':{
        assert.equal(p.threadId,threadId);assert.equal(p.family,'files');
        calls.push(p);
        if(!online)throw Error('AGENT_DISCONNECTED');
        if(p.revision!==revision())throw Error('CAPABILITIES_CHANGED');
        const args=p.params;
        if(p.action==='inspect'||p.action==='read'){
          const response=await agent.call('files',p.action,args);
          if(readGate&&p.action==='read'){
            const gate=readGate;readGate=undefined;gate.started.resolve();await gate.resume.promise;
          }
          return response;
        }
        if(p.action==='open'||p.action==='reveal'){
          assert.equal(args.confirmed,true);
          const item=await agent.call('files','inspect',{path:args.path,verifyContent:true,expectedPath:args.expectedPath});
          if(item.version!==args.version||item.contentVersion!==args.contentVersion)throw Error('VERSION_CONFLICT');
          launches.push({action:p.action,...args});
          if(openGate){const gate=openGate;openGate=undefined;gate.started.resolve();await gate.resume.promise;}
          return {status:'launched',path:item.path,source:'client'};
        }
        break;
      }
      case 'workbench.cancel':return {status:'cancelling'};
    }
    errors.push(operation);
    throw Error('Unexpected file fixture operation');
  }
  server.on('connection',(socket,request)=>{
    if(request.url.startsWith('/ws/agent')){
      assert(native);agent.accept(socket);return;
    }
    socket.on('message',raw=>{
      const message=JSON.parse(String(raw));
      if(message.type!=='request')return;
      const envelope={type:'response',requestId:message.requestId};
      void handle(socket,message).then(data=>send(socket,{...envelope,ok:true,data}))
        .catch(e=>send(socket,{...envelope,ok:false,error:e.message}));
    });
  });
  async function close(){
    await desktop?.close();
    await agent.close?.();
    for(const socket of server.clients)socket.terminate();
    await new Promise(done=>server.close(done));
  }
  try{
    desktop=await startV1Desktop({port:server.address().port,output,workspaceRoot:root,native,userId,deviceId,language});
    desktop.page.on('pageerror',error=>errors.push(error.message));
    await agent.waitReady();
    const hold=type=>{
      const gate={started:Promise.withResolvers(),resume:Promise.withResolvers()};
      if(type==='read')readGate=gate;else openGate=gate;
      return {waiting:()=>Promise.race([gate.started.promise,new Promise((_,fail)=>setTimeout(()=>fail(Error('fixture gate timeout')),8500).unref())]),
        release:()=>gate.resume.resolve()};
    };
    return {root,output,close,calls,errors,launches,hold,page:desktop.page,
      async disconnect(){status(false);await agent.disconnect();},
      reconnect(){status(true);},disconnectUI(){ui.close();},
      replaceBinding(){status(true,'different-device-installation');}};
  }catch(e){await close();throw e;}
}
