// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Synthetic result fixture, actual isolated Tauri UI and Local Agent IPC.
// Original files, model service and production configuration are not used.
import {WebSocketServer} from 'ws';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {startV1Desktop,respondToAgent} from '../support/v1-desktop.mjs';

assert(process.argv.includes('--native'),'Requires the isolated native QA executable');
const english=process.argv.includes('--en');
const tr=(zh,en)=>english?en:zh;
await mkdir('target',{recursive:true});
const output=await mkdtemp(resolve('target/v1-ui-')),workspaceRoot=join(output,'workspace');
await mkdir(workspaceRoot);
const path=join(workspaceRoot,'fixture.png');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJ0lEQVR4nO3NMQ0AAAwDoPpXVllVsWMJGCA9FoFAIBAIBAKBQPAlGGDXYIj+Um+RAAAAAElFTkSuQmCC','base64');
await writeFile(path,png);
const server=new WebSocketServer({host:'127.0.0.1',port:0});await once(server,'listening');
const threadId='reference-example',turnId='fixture-turn';
const thread={id:threadId,name:'Image review',status:{type:'idle'},turns:[{id:turnId,status:'completed',items:[
  {type:'userMessage',id:'u1',content:[{type:'text',text:'test [platform-message:qa-message]'}]},
  {type:'agentMessage',id:'a1',text:'QA example'},
]}]};
const calls=[],errors=[];
let desktop,sequence=0;
const ready=Promise.withResolvers();
server.on('connection',socket=>socket.on('message',async raw=>{
  const frame=JSON.parse(String(raw));
  if(respondToAgent(socket,frame)||frame.type!=='request')return;
  const {operation,requestId,payload:p={}}=frame;
  calls.push({operation,p});
  let data={};
  if(operation==='session.initialize')data={userAgent:'Image fixture'};
  if(operation==='model.list')data={data:[{id:'demo',model:'demo',isDefault:true,inputModalities:['text','image']}]};
  if(operation==='conversation.list')data={data:p.archived?[]:[{...thread,turns:[]}]};
  if(['conversation.resume','conversation.read'].includes(operation))data=await ready.promise;
  if(operation==='conversation.turn.create')data={turn:{id:'demo-next'},submission:{status:'sent',attachments:[]}};
  socket.send(JSON.stringify({type:'response',requestId,ok:true,data}));
  if(operation==='session.initialize')socket.send(JSON.stringify({type:'event',eventType:'codex.notification',name:'device/status',data:{deviceId:'v1-qa',agent:'online'},sequence:++sequence}));
}));
try{
  desktop=await startV1Desktop({port:server.address().port,language:english?'en':'zh-CN',native:true,workspaceRoot,output});
  const {page}=desktop;
  page.on('pageerror',e=>errors.push(e.message));
  const {identity,stat}=await page.evaluate(async path=>{
    const request=(method,params={})=>window.__TAURI_INTERNALS__.invoke('attachment_request',{method,params});
    return {identity:await request('attachment/identity'),stat:await request('file/stat',{path})};
  },path);
  const picture={...stat,id:'saved-image',turnId,threadId,deviceId:identity.deviceId,deviceKey:identity.deviceKey,status:'saved',source:'generatedImage'};
  const attachment={...stat,id:'document',kind:'document',name:'fixture.pdf',source:'localFile',deviceId:identity.deviceId,
    state:'partial',transfer:'uploaded',readThrough:{section:3,offset:42},providerStatus:'rejected'};
  ready.resolve({thread,outputs:[picture],attachmentSubmissions:[{clientMessageId:'qa-message',turnId,status:'sent',content:'Review example',attachments:[attachment]}]});
  const reference=()=>page.getByRole('button',{name:tr('用作参考图','Use as reference'),exact:true});
  await page.locator('.output-image-button img').waitFor();
  await page.getByText(tr('已上传至中央','Uploaded to central'),{exact:false}).waitFor();
  await page.getByText(tr('提供方拒绝了本次输入','Provider rejected this input'),{exact:false}).waitFor();
  await page.getByText(tr('已读至第 3 节第 42 字节','Through section 3, byte 42'),{exact:false}).waitFor();
  await reference().click();
  await page.locator('.attachment-card .composer-remove-button').waitFor();
  assert(!calls.some(r=>r.operation==='conversation.turn.create'));
  await page.screenshot({path:join(output,'image-reference.png')});
  await reference().click();
  await reference().waitFor();
  assert.equal(await page.locator('.attachment-card .composer-remove-button').count(),1);
  const input=page.locator('[contenteditable=true]').first();
  await input.fill('Use the fixture for reference');
  await input.press('Enter');
  for(let i=0;i<100&&!calls.some(c=>c.operation==='conversation.turn.create');i++)await page.waitForTimeout(100);
  const payload=calls.find(c=>c.operation==='conversation.turn.create')?.p;
  assert.equal(payload?.attachments?.length,1);
  assert.equal(payload.attachments[0].path,stat.path);
  assert.equal(payload.attachments[0].version,stat.version);
  assert.equal(payload.attachments[0].source,'localFile');
  assert.equal(payload.deviceKey,identity.deviceKey);
  assert(!JSON.stringify(payload).includes('base64'));
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,english,native:true,output,checks:['source device','safe preview','partial','provider rejection','add reference','no automatic turn','duplicate','original version','no image bytes in UI payload']}));
}catch(error){
  console.error(JSON.stringify({output,calls:calls.map(r=>r.operation),errors}));
  await desktop?.page.screenshot({path:join(output,'attachment-failure.png'),timeout:2000}).catch(()=>{});
  throw error;
}finally{
  ready.resolve({thread});
  await desktop?.close();
  for(const socket of server.clients)socket.terminate();
  await new Promise(done=>server.close(done));
}
