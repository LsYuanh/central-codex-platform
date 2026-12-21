// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { respondToAgent,startV1Desktop } from '../support/v1-desktop.mjs';

const en=process.argv.includes('--en');
const tr=(cn,english)=>en?english:cn;
const gateway=new WebSocketServer({host:'127.0.0.1',port:0});
await once(gateway,'listening');
const calls=[],errors=[];
let desktop,peer,firstMiss=true;
const rows=['A','B','C'].map((id,i)=>({id,name:'Fixture '+id,updatedAt:1758540000-60*i}));
const send=data=>peer.send(JSON.stringify(data));
const event=(name,threadId,turnId,status)=>send({type:'event',name,data:{threadId,turn:{id:turnId,status}}});
gateway.on('connection',socket=>socket.on('message',raw=>{
  const req=JSON.parse(String(raw));
  if(respondToAgent(socket,req))return;
  if(req.type==='approval.response'){errors.push('Unexpected approval');return;}
  if(req.type!=='request')return;
  const id=req.payload?.threadId;
  calls.push([req.operation,id]);
  const reply=(data,error)=>socket.send(JSON.stringify({type:'response',requestId:req.requestId,data,error,ok:!error}));
  switch(req.operation){
    case 'session.initialize':
      peer=socket;
      send({type:'gateway.ready',agent:'online',deviceId:'v1-qa'});
      return reply({platformCapabilities:{catalog:{revision:'test'}}});
    case 'model.list':return reply({data:[]});
    case 'capability.list':return reply({revision:'test',generation:1,capabilities:[{id:'terminal',version:1,operations:['list'],state:'ready',executionTarget:'client'}]});
    case 'workbench.action':
      if(req.payload.family==='terminal'&&req.payload.action==='list')return reply({sessions:[]});
      return reply(null,'UNAVAILABLE');
    case 'conversation.list':return reply({data:rows,nextCursor:null});
    case 'conversation.resume':
      if(id==='C'&&firstMiss){firstMiss=false;return reply(null,'THREAD_HISTORY_UNAVAILABLE');}
      return reply({thread:{id}});
    case 'conversation.read':return reply({thread:{id,turns:[{id:'turn-'+id,status:'completed',items:[
      {id:'msg-'+id,type:'agentMessage',text:'Current history '+id},
    ]}]}});
    case 'conversation.turn.cancel':
      event('turn/completed',id,'turn-running','interrupted');
      return reply({});
    default:errors.push(req.operation);return reply(null,'UNEXPECTED');
  }
}));
try{
  desktop=await startV1Desktop({port:gateway.address().port,language:en?'en':'zh-CN'});
  const {page,output}=desktop;
  page.on('pageerror',err=>errors.push(err.message));
  const editor=page.locator('.composer-editor');
  const dialog=page.locator('.command-dialog');
  const menu=page.getByTestId('command-menu');
  const search=dialog.getByRole('combobox');
  const history=id=>page.getByText('Current history '+id,{exact:true}).waitFor();
  const button=(zh,eng)=>dialog.getByRole('button',{name:tr(zh,eng),exact:true});
  await history('A');
  // Replace only notification delivery. No real permission prompt or OS
  // message is emitted. Native activation still follows the actual app IPC.
  await page.evaluate(()=>{
    class FixtureNotification {
      static permission='default';
      static delivered=[];
      static async requestPermission(){this.permission='denied';return this.permission;}
      constructor(title,options){this.title=title;this.body=options.body;FixtureNotification.delivered.push(this);}
      close(){this.closed=true;this.onclose?.();}
    }
    Object.defineProperty(window,'Notification',{value:FixtureNotification,configurable:true});
    window.dispatchEvent(new Event('focus'));
  });
  await editor.fill('保留草稿');
  await editor.evaluate(node=>node.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyK',key:'k',ctrlKey:true,isComposing:true,bubbles:true})));
  assert.equal(await dialog.isVisible(),false);
  await page.keyboard.press('Control+k');
  await search.waitFor();
  await page.screenshot({path:join(output,'commands.png')});
  await search.fill('Fixture B');
  await search.press('Enter');
  await history('B');
  await page.keyboard.press('Control+1');
  await history('A');
  assert.equal(await editor.textContent(),'保留草稿');
  await page.keyboard.press('Control+3');
  await page.locator('[data-recovery=missing]').waitFor();
  await page.keyboard.press('Control+Shift+y');
  await history('C');
  await page.keyboard.press('Control+1');
  await history('A');
  event('turn/started','A','turn-running','inProgress');
  await page.locator('.send-button-stop').waitFor();
  await page.keyboard.press('Control+Shift+Period');
  await page.locator('.send-button-stop').waitFor({state:'hidden'});
  assert.equal(calls.filter(([op])=>op==='conversation.turn.cancel').length,1);
  await page.keyboard.press('Control+Backquote');
  await page.locator('[data-feature=terminal][aria-pressed=true]').waitFor();
  await menu.click();
  await search.fill(tr('切换工作台','Toggle workbench'));
  await search.press('Enter');
  await page.locator('#workbench').waitFor({state:'hidden'});
  await page.keyboard.press('Control+Slash');
  await button('启用系统通知','Enable notifications').click();
  await dialog.getByText(/已拒绝通知|Permission denied/).waitFor();
  await page.evaluate(()=>{Notification.permission='granted';});
  await button('重新检查权限','Check permission').click();
  await button('关闭系统通知','Disable notifications').waitFor();
  const binding=dialog.getByRole('button',{name:/搜索对话 ·|Search chats ·/});
  await binding.click();
  await binding.press('Control+k');
  await dialog.getByText(/其他命令使用|shortcut is in use/).waitFor();
  await binding.press('Control+Shift+h');
  await dialog.getByText(/快捷键已更新|Shortcut updated/).waitFor();
  await dialog.getByRole('checkbox').check();
  await page.evaluate(()=>{document.documentElement.dataset.theme='dark';});
  await page.screenshot({path:join(output,'preferences.png')});
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+Shift+h');
  await page.waitForFunction(()=>document.activeElement===document.querySelector('.thread-search input'));
  await editor.focus();
  event('turn/completed','B','turn-B','completed');
  event('turn/completed','B','turn-B','completed');
  await page.waitForFunction(()=>Notification.delivered.length===1);
  const payload=await page.evaluate(()=>Notification.delivered[0].body);
  assert(!payload.includes('Fixture')&&!payload.includes('history'));
  await page.evaluate(()=>Notification.delivered[0].onclick(new Event('click')));
  await history('B');
  await page.waitForFunction(()=>document.activeElement?.dataset.turnId==='turn-B');
  send({type:'approval.request',requestId:'request-1',method:'item/commandExecution/requestApproval',kind:'approval',data:{threadId:'A',turnId:'turn-A'}});
  await page.waitForFunction(()=>Notification.delivered.length===2);
  send({type:'approval.resolved',requestId:'request-1'});
  await page.waitForFunction(()=>Notification.delivered[1].closed===true);
  await page.locator('.background-notice').waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>Notification.delivered[1].onclick),null);
  await page.keyboard.press('Control+Alt+u');
  await dialog.getByText(/任务已完成|Task completed/).waitFor();
  await page.screenshot({path:join(output,'tasks.png')});
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+f');
  await search.fill('Current history');
  await search.press('Enter');
  await page.waitForFunction(()=>document.activeElement?.classList.contains('chat-bubble'));
  assert.equal(calls.filter(([op])=>op==='conversation.turn.create').length,0);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,output,native:desktop.native,english:en,checks:['IME','switch','draft','stop','retry','workbench','binding conflict','permission recovery','notification target','stale approval','find']}));
}catch(error){
  if(desktop)await desktop.page.screenshot({path:join(desktop.output,'command-failed.png')}).catch(()=>{});
  console.error(JSON.stringify({output:desktop?.output,errors,calls:calls.slice(-12)}));
  throw error;
}finally{
  await desktop?.close();
  for(const socket of gateway.clients)socket.terminate();
  await new Promise(done=>gateway.close(done));
}
