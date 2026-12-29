// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Isolated workbench UI bridge. Gateway responses are fixtures. Operations
// cross the AgentRPC transport to the real client Agent in both test modes.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { createV1AgentPeer, startV1Agent } from './v1-agent.mjs';
import { startV1Desktop } from './v1-desktop.mjs';

export async function startV1Workbench({
  workspaceRoot,output,projectRoot,native=process.argv.includes('--native'),env={},viewport,language,
}={}) {
  await mkdir('target',{recursive:true});
  output = output ? resolve(output) : await mkdtemp(resolve('target/v1-workbench-'));
  const root = resolve(workspaceRoot ?? join(output,'workspace'));
  await mkdir(root,{recursive:true});
  const agent = native
    ? createV1AgentPeer({userId:'v1-user',deviceId:'v1-device',threadId:'v1-thread'})
    : await startV1Agent({workspaceRoot:root,env});
  const {userId,deviceId,threadId} = agent;
  const project = {id:'fixture-project',revision:1,name:'V1 QA',folders:[resolve(projectRoot??root)]};
  const thread = {id:threadId,name:'V1 QA',clientProject:project,turns:[],updatedAt:1758540000};
  const server = new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  const calls = [], errors = [], pending = new Map();
  let desktop, ui, closed=false, generation=1, online=true;
  const revision = ()=>'qa-'+generation;
  const send = (peer,data)=>{if(peer?.readyState===1)peer.send(JSON.stringify(data));};
  const catalog = () => ({
    revision:revision(),generation,
    capabilities:agent.report.features.map(item=>{
      const unavailable = item.unavailable ?? {};
      const operations = online ? item.operations.filter(action=>!unavailable[action]) : [];
      return {...item,unavailable,operations,state:operations.length?'ready':'unavailable',
        ...(!online ? {reason:'AGENT_OFFLINE'} : {}),executionTarget:'client',implementation:'platform'};
    }),
  });
  async function handle(peer,request) {
    const {operation,payload:p={}} = request;
    calls.push({operation,family:p.family,action:p.action,threadId:p.threadId});
    switch (operation) {
      case 'session.initialize': {
        await agent.waitReady();
        ui=peer;
        send(peer,{type:'gateway.ready',agent:online?'online':'offline',deviceId});
        return {platformCapabilities:{catalog:{revision:revision()},projects:true}};
      }
      case 'model.list': return {data:[]};
      case 'project.list': return {projects:[project]};
      case 'conversation.list': return {data:p.archived?[]:[thread],nextCursor:null};
      case 'conversation.resume':
      case 'conversation.read':
        assert.equal(p.threadId,threadId);
        return {thread};
      case 'capability.list': return catalog();
      case 'workbench.action': {
        assert.equal(p.threadId,threadId);
        if (p.revision!==revision()) throw Error('CAPABILITIES_CHANGED');
        if (!online) throw Error('AGENT_DISCONNECTED');
        const controller = new AbortController();
        pending.set(p.operationId,controller);
        try {
          return await agent.call(p.family,p.action,p.params,{
            threadId,operationId:p.operationId,signal:controller.signal,
            timeoutMs:p.action==='action.run'?640000:90000,
          });
        } finally { pending.delete(p.operationId); }
      }
      case 'workbench.cancel':
        pending.get(p.operationId)?.abort();
        return {status:'cancellationRequested'};
      default:
        errors.push('Unexpected operation '+operation);
        throw Error('Unexpected fixture operation '+operation);
    }
  }
  server.on('connection',(peer,request)=>{
    const path = new URL(request.url,'ws://127.0.0.1').pathname;
    if (path.endsWith('/agent')) {
      assert(native,'The browser fixture must not start a second Agent');
      agent.accept(peer);
      return;
    }
    peer.on('error',()=>{});
    peer.on('message',raw=>{
      const request=JSON.parse(String(raw));
      if(request.type!=='request') return;
      const envelope={type:'response',requestId:request.requestId};
      void handle(peer,request).then(data=>send(peer,{...envelope,ok:true,data}))
        .catch(error=>send(peer,{...envelope,ok:false,error:error.message}));
    });
  });
  async function close() {
    if(closed)return;
    closed=true;
    for (const controller of pending.values()) controller.abort();
    await desktop?.close();
    await agent.close?.();
    for (const peer of server.clients) peer.terminate();
    await new Promise(done=>server.close(done));
  }
  try {
    desktop = await startV1Desktop({port:server.address().port,userId,deviceId,workspaceRoot:root,output,native,env,viewport,language});
    const {page}=desktop;
    page.on('pageerror',err=>errors.push(err.message));
    await agent.waitReady();
    const toggle=page.getByTestId('workbench-toggle');
    await toggle.waitFor();
    await page.locator('[data-recovery="restoring"]').waitFor({state:'hidden'});
    async function openPanel(featureId) {
      if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();
      await page.locator('[data-feature="'+featureId+'"]').click();
    }
    async function disconnectUI() {
      const previous=ui;
      ui.close();
      for(let i=0;i<180 && previous===ui;i++) await delay(75);
      assert.notEqual(previous,ui,'UI did not reconnect');
    }
    async function disconnectAgent() {
      function update(value) {
        online=value;
        generation++;
        send(ui,{type:'device.status',deviceId,agent:value?'online':'offline',capabilityRevision:revision()});
      }
      update(false);
      await agent.disconnect();
      update(true);
    }
    return {page,output,root,close,call:agent.call,threadId,userId,deviceId,native,desktopPid:desktop.qaProcess?.pid,
      get report(){return agent.report;},calls,errors,openPanel,disconnectAgent,disconnectUI};
  } catch(error) {
    await desktop?.page.screenshot({path:join(output,'workbench-startup-failed.png')}).catch(()=>{});
    await close();
    throw error;
  }
}
