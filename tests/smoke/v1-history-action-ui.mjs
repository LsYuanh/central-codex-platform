// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Synthetic, isolated history and gateway protocol fixture. No local commands or real accounts.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {once} from 'node:events';
import {WebSocketServer} from 'ws';
import {startV1Desktop,respondToAgent} from '../support/v1-desktop.mjs';
import {HistoryActions} from '../../services/central-gateway/dist/history-actions.js';

const english=process.argv.includes('--en'),tr=(zh,en)=>english?en:zh;
const empty=process.argv.includes('--empty');
const server=new WebSocketServer({host:'127.0.0.1',port:0});
await once(server,'listening');
const principal={userId:'v1-qa',deviceId:'v1-qa'};
const root='primary';
const catalog={revision:'one',generation:1,capabilities:[{id:'history',version:1,operations:['list','search','observe','context','clear','preview','apply'],
  state:'ready',executionTarget:'central',implementation:'platform',unavailable:{}}]};
const requests=[],errors=[];
let ui,desktop,seq=0;
function event(name,data) {
  if(ui?.readyState===1)ui.send(JSON.stringify({type:'event',eventType:'codex.notification',name,data,sequence:++seq}));
}

const local="local",other="other",docTitle=tr('发版检查','Release checklist');
const documents=new Map([
  [root,{id:root,deviceId:principal.deviceId,name:tr('当前对话','Active conversation')}],
  [local,{id:local,deviceId:principal.deviceId,name:docTitle}],
  [other,{id:other,deviceId:'workstation',name:tr('异机任务','Remote task'),isArchived:true}],
]);
const states={ownedThreadIdsByUser:new Map([[principal.userId,new Set(documents.keys())]]),
  threadOwnerById:new Map([...documents.keys()].map(id=>[id,principal.userId])),threadSummaryById:documents,extensions:{}};
const history=new HistoryActions({
  catalog:states,persist(){},invalidate(){},check(){},access(){return 'ask';},
  approval:id=>id===other,busy:id=>id===other,
  async read(_,id){
    const turns=id===root?[]:[
      {id:"first",status:"completed",items:[{type:"userMessage",text:tr("检查发布分支","Inspect the release branch")},
        {type:"agentMessage",text:tr("已经核对版本和依赖。","Checked version and dependencies.")}]},
      {id:"second",status:"completed",items:[{type:"userMessage",text:"Verify smoke tests"},
        {type:"agentMessage",text:tr("请保留原有任务。","Keep the original task.")}]},
    ];
    return {thread:{id,turns}};
  },
  async target(){return {check(){},view:{deviceId:principal.deviceId,directory:'D:/Workspace',binding:'current'}};},
  async create(){return {id:'new-local',summary:{}};},
});
server.on('connection', socket=>socket.on('message',async raw=>{
  const frame=JSON.parse(String(raw));
  if(respondToAgent(socket,frame)||frame.type!=='request')return;
  const {operation,requestId,payload={}}=frame;
  requests.push({operation,...payload});
  let data={},error;
  try {
    switch(operation){
      case 'session.initialize': ui=socket;data={userAgent:'history-UI-fixture',platformCapabilities:{catalog}};break;
      case 'capability.list':data=catalog;break;
      case 'model.list':data={data:[{id:'test',model:'test',displayName:'Test',isDefault:true}]};break;
      case 'conversation.list':data={data:payload.archived||empty?[]:[{id:root,name:'QA',updatedAt:1760000000,status:{type:'idle'}}]};break;
      case 'conversation.read':
      case 'conversation.resume':data={thread:{id:payload.threadId,name:'QA',turns:[],status:{type:'idle'}}};break;
      case 'history.action':data=await history.action(principal,payload);break;
      default:throw Error('Unexpected operation '+operation);
    }
  } catch(e){error=e.message;}
  socket.send(JSON.stringify({type:'response',requestId,ok:!error,...(error?{error}:{data})}));
  if(operation==='session.initialize')event('device/status',{deviceId:principal.deviceId,agent:'online'});
}));

try {
  desktop=await startV1Desktop({port:server.address().port,language:english?'en':'zh-CN'});
  const {page,native,output}=desktop;
  page.on('pageerror',e=>errors.push(e.message));
  await page.getByTestId('workbench-toggle').click();
  await page.locator('[data-feature="history"]').click();
  const panel=page.locator('.hist-panel');
  const button=(zh,en)=>panel.getByRole('button',{name:tr(zh,en),exact:true});

  const mode=name=>panel.locator('[data-history="'+name+'"]');
  const goBack=()=>button('返回','Back').click();
  const confirm=page.getByTestId('history-confirm');
  const query=page.getByTestId('history-query');
  await panel.locator('[data-source="local"]').click();
  await panel.locator('[data-turn="first"]').check();
  await mode('branch').click();
  await confirm.waitFor();
  assert.equal(requests.find(r=>r.action==='preview').turnId,'first');
  assert(!(await page.getByTestId('history-preview').textContent()).includes('Verify smoke tests'));
  await goBack();
  await panel.locator('[data-turn="second"]').check();
  await mode('rollback').click();
  await confirm.waitFor();
  await page.screenshot({path:join(output,'history-rollback.png')});
  assert(!requests.some(r=>r.action==='apply'||r.operation==='conversation.turn.create'));
  await goBack();
  await mode('compact').click();
  const outline=page.getByTestId('history-outline');
  assert((await outline.inputValue()).includes('Verify smoke tests'));
  await outline.fill('  ');
  assert(await confirm.isDisabled());
  await outline.fill('A short summary');
  await goBack();await goBack();
  await page.getByTestId('history-body').check();
  await query.fill('smoke tests');
  await panel.getByRole('combobox').selectOption('archived');
  await button('搜索','Search').click();
  await panel.locator('.hist-item').first().waitFor();
  assert.equal(await panel.locator('.hist-item').count(),1);
  await panel.locator('.hist-item').click();
  await mode('handoff').waitFor();
  assert(await panel.locator('[data-turn="second"]').isChecked());
  assert.equal(await mode('branch').count(),0);
  if(empty){
    assert.equal(await mode('quote').count(),0);
    assert.equal(requests.find(r=>r.action==='context').threadId,'');
  }else{
    await mode('quote').click();
    await confirm.click();
    await button('移除','Remove').waitFor();
    assert.equal(documents.get(root).historyLinks[0].sourceId,other);
    await button('移除','Remove').click();
    await page.getByTestId('history-links').waitFor({state:'hidden'});
    assert(documents.get(root).historyLinks[0].cleared);
    await panel.locator('.hist-item').click();
  }
  await mode('handoff').click();
  await confirm.waitFor();
  if(!native)await page.setViewportSize({width:790,height:750});
  await panel.getByText('D:/Workspace',{exact:false}).waitFor();
  assert(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth+2));
  await page.screenshot({path:join(output,'history-handoff.png')});
  await confirm.click();
  await page.waitForFunction(()=>!document.querySelector('[data-testid="history-confirm"]'));
  assert.equal(documents.get('new-local').permissionMode,'ask');
  assert.equal(documents.get('new-local').deviceId,principal.deviceId);
  assert.equal(documents.get('new-local').historyLinks[0].mode,'handoff');
  assert(!requests.some(r=>r.operation==='conversation.turn.create'));
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,native,english,empty,output,checks:['branch','rollback','outline','search','locate',...(empty?['empty target']:['quote','remove']),'handoff','no replay']}));
} catch(error){
  console.error(JSON.stringify({output:desktop?.output,errors,calls:requests.map(c=>c.action??c.operation)}));
  await desktop?.page.screenshot({path:join(desktop.output,'history-failure.png'),timeout:2000}).catch(()=>{});
  throw error;
} finally {
  await desktop?.close();
  for(const socket of server.clients)socket.terminate();
  await new Promise(done=>server.close(done));
}
