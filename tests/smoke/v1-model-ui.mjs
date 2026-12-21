// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {WebSocketServer} from 'ws';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {startV1Desktop,respondToAgent} from '../support/v1-desktop.mjs';

const english=process.argv.includes('--en');
const server=new WebSocketServer({host:'127.0.0.1',port:0});await once(server,'listening');
const requests=[],errors=[],models=Array.from({length:100},(_,i)=>({
  id:'choice-'+i,model:'model-'+i,displayName:'Choice '+i,isDefault:i===0,inputModalities:['text'],
  defaultReasoningEffort:'high',supportedReasoningEfforts:[{reasoningEffort:'high'}],serviceTiers:[{id:'fast',name:'Faster'}],
}));
const last={id:'last-ui',model:'last-wire',displayName:'Last model',inputModalities:['text','image'],supportedReasoningEfforts:[],serviceTiers:[]};
const thread={id:'selection',name:'Selection example',turns:[],status:{type:'idle'}};
let desktop,order=0;
server.on('connection',socket=>socket.on('message',raw=>{
  const frame=JSON.parse(String(raw));
  if(respondToAgent(socket,frame)||frame.type!=='request')return;
  const {operation,requestId,payload:p={}}=frame;
  requests.push({operation,p});
  const data={
    'session.initialize':{userAgent:'Fixture',platformCapabilities:{planMode:true}},
    'conversation.list':{data:p.archived?[]:[thread]},
    'conversation.resume':{thread},
    'conversation.read':{thread},
    'conversation.turn.create':{turn:{id:'demo-turn'},submission:{status:'sent',attachments:[]}},
    'model.list':{platformCatalogRevision:'r1',data:p.cursor?[models.at(-1),last]:models,nextCursor:p.cursor?null:'last-page'},
    'collaboration.list':{data:[]},
  }[operation]??{};
  socket.send(JSON.stringify({type:'response',requestId,ok:true,data}));
  if(operation==='session.initialize')socket.send(JSON.stringify({type:'event',eventType:'codex.notification',name:'device/status',data:{deviceId:'v1-qa',agent:'online'},sequence:++order}));
}));
try{
  desktop=await startV1Desktop({port:server.address().port,language:english?'en':'zh-CN'});
  const {page,native,output}=desktop;
  page.on('pageerror',error=>errors.push(error.message));
  const picker=page.locator('.model-picker'),open=picker.locator(':scope > summary');
  await picker.locator('.model-picker-name').filter({hasText:'Choice 0'}).waitFor();
  const menu=picker.locator('.model-picker-submenu');
  await open.click();
  await menu.nth(2).locator('summary').click();
  await picker.getByRole('button',{name:'Faster'}).click();
  await picker.locator('.model-picker-fast').waitFor();
  await menu.nth(0).locator('summary').click();
  assert.equal(await menu.nth(0).getByRole('button').count(),102);
  await picker.getByRole('button',{name:'Last model',exact:true}).click();
  assert.equal(await picker.locator('.model-picker-fast').count(),0);
  assert(!/high/.test(await open.innerText()));
  await picker.getByText(english?'Inputs · text / image':'输入 · 文字 / 图片',{exact:true}).waitFor();
  await page.screenshot({path:join(output,'last-model.png')});
  await open.click();
  const input=page.locator('[contenteditable=true]').first();
  await input.fill('Check the fixture only');
  await input.press('Enter');
  for(let i=0;i<60&&!requests.some(r=>r.operation==='conversation.turn.create');i++)await page.waitForTimeout(100);
  const turn=requests.find(r=>r.operation==='conversation.turn.create')?.p;
  assert.equal(turn?.model,'last-wire');
  assert.equal(turn.collaborationMode.settings.model,'last-wire');
  assert.equal(turn.collaborationMode.settings.reasoning_effort,null);
  assert.equal(turn.effort,undefined);
  assert.equal(turn.serviceTierForTurn,'default');
  assert(requests.some(r=>r.operation==='model.list'&&r.p.cursor==='last-page'));
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,english,native,output,checks:['101 models','duplicate boundary','model id','reset previous effort','reset speed','input types','wire options']}));
}catch(error){
  console.error(JSON.stringify({output:desktop?.output,calls:requests.map(r=>r.operation),errors}));
  await desktop?.page.screenshot({path:join(desktop.output,'model-failure.png'),timeout:2000}).catch(()=>{});
  throw error;
}finally{
  await desktop?.close();
  for(const socket of server.clients)socket.terminate();
  await new Promise(done=>server.close(done));
}
