// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Exercise the desktop's actual transport, workbench and child task panel
// against an explicitly isolated UI fixture. No upstream account is accessed.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { startV1Desktop, respondToAgent } from '../support/v1-desktop.mjs';

const english = process.argv.includes('--en');
const tr = (zh,en) => english ? en : zh;
const root = 'owner-thread';
const rows = [{id:root,name:'Agent QA',updatedAt:1760000000,status:{type:'idle'}}];
const catalog = {revision:'one',generation:1,capabilities:[{id:'agents',version:1,state:'ready',executionTarget:'central',implementation:'platform',
  operations:['list','spawn','guide','stop','stopAll','collect'],unavailable:{}}]};
const gateway = new WebSocketServer({host:'127.0.0.1',port:0});
await new Promise(done=>gateway.once('listening',done));
const tasks = [], calls = [], errors = [];
let desktop, sequence = 0, ready = false, agent = false, dropped = false;
gateway.on('connection', socket => socket.on('message', raw => {
  const frame = JSON.parse(String(raw));
  if (respondToAgent(socket,frame)) { agent = true; return; }
  if (frame.type !== 'request') return;
  const {operation,payload = {},requestId} = frame;
  calls.push({operation,payload});
  let data = {}, error;
  switch(operation) {
    case 'session.initialize': data = {userAgent:'agent-ui-fixture',platformCapabilities:{subagents:true,catalog}}; break;
    case 'capability.list': data = catalog; break;
    case 'model.list': data = {data:[{id:'primary',model:'primary',isDefault:true},{id:'review',model:'review',displayName:'Review model'}]}; break;
    case 'conversation.list': data = {data:payload.archived?[]:rows}; break;
    case 'conversation.resume':
    case 'conversation.read': data = {thread:{id:payload.threadId,name:'Agent QA',turns:[],status:{type:'idle'}}}; break;
    case 'agent.action': {
      if (payload.threadId !== root) {data={records:[],descendants:[],readOnly:true,unfinished:0};break;}
      const {action,role,task,model,readOnly} = payload;
      if (action === 'spawn' && !tasks.some(t=>t.requestId===payload.requestId)) {
        const index = tasks.length + 1;
        tasks.push({id:'job-'+index,requestId:payload.requestId,parentId:root,rootId:root,threadId:'child-'+index,
          role,task,model:model??'primary',readOnly,depth:1,status:'running',permission:'auto',deviceId:'v1-qa',elapsedMs:8200,changedFiles:[]});
        // Simulate an ambiguous transport failure after acceptance.
        if(!dropped) {dropped=true;error='RESPONSE_LOST';}
      }
      if (action === 'guide') {
        const item = tasks.find(t=>t.id===payload.id);
        Object.assign(item,{status:'completed',result:'Ordering verified',changedFiles:['src/router.ts']});
      }
      if (action === 'stopAll' || action === 'stop') {
        for(const item of tasks) if(item.status==='running' && (action==='stopAll'||item.id===payload.id))item.status='stopped';
      }
      data={records:tasks,descendants:tasks.map(t=>t.threadId),readOnly:false,unfinished:tasks.filter(t=>t.status!=='completed').length};
      break;
    }
    default:error='UNEXPECTED_OPERATION ' + operation;
  }
  socket.send(JSON.stringify({type:'response',requestId,ok:!error,...(error?{error}:{data})}));
  if(operation==='session.initialize') {
    ready=true;
    socket.send(JSON.stringify({type:'event',eventType:'codex.notification',sequence:++sequence,name:'device/status',data:{agent:'online',deviceId:'v1-qa'}}));
  }
}));

try {
  desktop=await startV1Desktop({port:gateway.address().port,language:english?'en':'zh-CN'});
  const {page,output,native}=desktop;
  page.on('pageerror',e=>errors.push(e.message));
  const board=page.locator('.agent-board');
  const action=(zh,en)=>board.getByRole('button',{name:tr(zh,en),exact:true});
  await page.getByTestId('workbench-toggle').click();
  await page.locator('[data-feature="agents"]').click();
  const role=board.getByLabel(tr('代理角色','Role'),{exact:true});
  const task=board.getByLabel(tr('任务范围与交付内容','Scope and deliverable'),{exact:true});
  const model=board.getByRole('combobox');
  const readOnly=board.getByRole('checkbox');
  await role.fill('QA reviewer');
  await task.fill('Verify event order');
  assert(await readOnly.isChecked());
  await model.selectOption('review');
  await action('委派任务','Delegate').click();
  await board.getByRole('alert').getByText('RESPONSE_LOST').waitFor();
  assert.equal(await task.inputValue(),'Verify event order');
  await action('委派任务','Delegate').click();
  await board.getByText('QA reviewer',{exact:true}).waitFor();
  const sends=calls.filter(r=>r.payload.action==='spawn');
  assert.equal(sends.length,2);
  assert.equal(sends[0].payload.requestId,sends[1].payload.requestId);
  assert.equal(sends[0].payload.threadId,root);
  assert.equal(sends[0].payload.model,'review');
  assert.equal(sends[0].payload.readOnly,true);
  assert.equal(tasks.length,1);
  await action('追加指导','Guide').click();
  await board.getByLabel(tr('指导内容','Guidance')).fill('Check the latest receipt');
  await action('发送指导','Send guidance').click();
  await board.getByText('Ordering verified').waitFor();
  assert.equal(calls.find(c=>c.payload.action==='guide').payload.id,'job-1');
  await role.fill('Implementer');
  await task.fill('Implement the fix without touching unrelated changes');
  await readOnly.uncheck();
  await board.locator('.agent-warning').waitFor();
  await action('委派任务','Delegate').click();
  await board.getByText('Implementer',{exact:true}).waitFor();
  assert.equal(tasks[1].readOnly,false);
  await action('停止全部子任务','Stop all children').click();
  await board.getByText(tr('已停止','Stopped'),{exact:true}).waitFor();
  await action('汇总结果','Collect results').click();
  await board.getByText(tr('此项尚未完成。','This task is incomplete.')).waitFor();
  assert.equal(await board.getByText('Ordering verified').count(),1);
  assert.equal(tasks[0].status,'completed');
  assert.equal(tasks[1].status,'stopped');
  if (!native) await page.setViewportSize({width:790,height:750});
  assert(await board.evaluate(node=>node.scrollWidth<=node.clientWidth+2),'agent panel must not overflow horizontally');
  await page.screenshot({path:join(output,'agent-results.png')});
  await action('打开对话','Open chat').first().click();
  await board.waitFor({state:'detached'});
  assert(calls.some(c=>c.operation==='conversation.resume'&&c.payload.threadId==='child-1'));
  assert(ready && (!native || agent));
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,native,english,output,checks:['role','model','scope','retry','guide','stop','collect','openThread']}));
} catch(error) {
  console.error(JSON.stringify({errors,output:desktop?.output,calls:calls.map(c=>c.operation)}));
  await desktop?.page.screenshot({path:join(desktop.output,'agent-failure.png'),timeout:2000}).catch(()=>{});
  throw error;
} finally {
  await desktop?.close();
  for(const connection of gateway.clients)connection.terminate();
  await new Promise(done=>gateway.close(done));
}
