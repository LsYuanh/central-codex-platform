// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join,resolve } from 'node:path';
import { mkdtemp,mkdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { createV1AgentPeer } from '../support/v1-agent.mjs';
import { syntheticSpeech } from './v1-voice-fixture.mjs';

const {pcm}=syntheticSpeech();
const output=await mkdtemp(resolve('target','v1-voice-'));
const root=join(output,'workspace');
await mkdir(root);
const server=new WebSocketServer({host:'127.0.0.1',port:0});
await once(server,'listening');
const threadId='voice-fixture-1';
const peer=createV1AgentPeer({userId:'test',deviceId:'default-device',threadId});
let leaked=false;
server.on('connection',socket=>{
  socket.on('message',raw=>{if(String(raw).includes('pcm')||String(raw).includes('天气'))leaked=true;});
  peer.accept(socket);
});
const binary=process.env.AGENT_SMOKE_BINARY??resolve('target/debug/local-agent.exe');
const agent=spawn(binary,['--workspace-root',root,'--gateway-url','ws://127.0.0.1:'+server.address().port+'/ws/agent','--attachment-stdio'],{
  windowsHide:true,stdio:['pipe','pipe','ignore'],env:{...process.env,LOCALAPPDATA:output,XDG_DATA_HOME:output,APPDATA:output,HOME:output,YUANZHOU_WORKBENCH_DATA_DIR:join(output,'state')}});
const lines=createInterface({input:agent.stdout});
let seq=0;
async function call(method,params={}){
  const id=++seq;
  const wait=once(lines,'line',{signal:AbortSignal.timeout(12000)});
  agent.stdin.write(JSON.stringify({id,method:'voice/'+method,params})+'\n');
  const value=JSON.parse((await wait)[0]);
  assert.equal(value.id,id);
  if(!value.ok)throw Error(value.error);
  return value.result;
}
try{
  await peer.waitReady();
  const available=await call('status');
  assert.equal(available.origin,'localVoice');assert.equal(available.realtime,false);
  assert(available.providers.includes('windows:zh-CN'),'Requires the offline Chinese Windows speech language pack');
  const ids={requestId:randomUUID(),threadId};
  const data={...ids,provider:'windows:zh-CN',format:'s16le-mono',sampleRate:16000,pcm:pcm.toString('base64')};
  await assert.rejects(call('transcribe',data),/VOICE_CONFIRM_REQUIRED/);
  await assert.rejects(call('transcribe',{...data,confirmed:true,sampleRate:22}),/VOICE_PCM_REQUIRED/);
  await assert.rejects(peer.call('voice','transcribe',{confirmed:true}),/UNSUPPORTED/);
  const started=await call('transcribe',{...data,confirmed:true});
  assert.equal(started.state,'running');
  await assert.rejects(call('result',{...ids,threadId:'other'}),/VOICE_JOB_GONE/);
  let result;
  for(let i=0;i<360;i++){
    await delay(200);
    result=await call('result',ids);
    if(result.state!=='running')break;
  }
  assert.equal(result?.state,'completed');
  assert.match(result?.text,/今天|天气|你好|很好/);
  await assert.rejects(call('result',ids),/VOICE_JOB_GONE/);
  const next={...ids,requestId:randomUUID()};
  await call('transcribe',{...data,...next,confirmed:true});
  assert.equal((await call('cancel',next)).state,'cancelled');
  await assert.rejects(call('result',next),/VOICE_JOB_GONE/);
  const last={...ids,requestId:randomUUID()};
  await call('transcribe',{...data,...last,confirmed:true});
  await peer.disconnect();
  await assert.rejects(call('result',last),/VOICE_JOB_GONE/);
  assert.equal(leaked,false);
  console.log(JSON.stringify({ok:true,output,provider:'windows:zh-CN',fixture:'synthetic only',characters:result.text.length,checks:['local IPC only','PCM validation','recognition','ownership','one-time result','cancel','disconnect']}));
}finally{
  if(agent.exitCode===null){const exited=once(agent,'exit');agent.kill();await exited;}
  for(const socket of server.clients)socket.terminate();
  server.close();
}
