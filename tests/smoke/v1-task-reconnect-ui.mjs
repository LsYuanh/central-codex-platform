// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Real App, isolated gateway fixture. No Agent commands, user data, or native alerts.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { respondToAgent, startV1Desktop } from '../support/v1-desktop.mjs';

const en=process.argv.includes('--en');
const tr=(zh,english)=>en?english:zh;
const gateway=new WebSocketServer({host:'127.0.0.1',port:0});
await once(gateway,'listening');
const calls=[],errors=[],answers=[];
let desktop,peer,connections=0,holdGoal=false,releaseGoal,offline=false;
let goal={threadId:'A',objective:'Test objective',status:'active',tokenBudget:null,tokensUsed:0,timeUsedSeconds:1};
const rows=['A','B','C','D'].map((id,i)=>({id,name:'Fixture '+id,updatedAt:1758540000-60*i}));
const send=data=>peer.send(JSON.stringify(data));
const device=state=>{offline=state==='offline';send({type:'device.status',agent:state,deviceId:'v1-qa'});};
const ask=(ticket,id='ordinary',recovered=true)=>send({
  type:'approval.request',requestId:ticket,method:'item/tool/requestUserInput',kind:'user-input',
  data:{threadId:'B',turnId:'turn-B',platformQuestion:{id,recovered,remainingMs:90_000},
    questions:id==='secret'?[{id:'field',question:'Secret fixture',isSecret:true}]:[
      {id:'choice',question:'Select scope',options:[{label:'Project'}]},
      {id:'detail',question:'Pending detail'},
    ]},
});
const resolve=(requestId,status)=>send({type:'approval.resolved',requestId,status});
const wait=async(check,label)=>{
  for(let i=0;i<200;i++){if(check())return;await delay(50);}
  assert.fail(label);
};
gateway.on('connection',socket=>socket.on('message',raw=>{
  const q=JSON.parse(String(raw));
  if(respondToAgent(socket,q))return;
  if(q.type==='approval.response'){answers.push(q);resolve(q.requestId,'resolved');return;}
  if(q.type!=='request')return;
  const id=q.payload?.threadId;
  calls.push([q.operation,id]);
  const reply=(data,error)=>socket.send(JSON.stringify({type:'response',requestId:q.requestId,data,error,ok:!error}));
  switch(q.operation){
    case 'session.initialize':
      peer=socket;connections++;
      send({type:'gateway.ready',agent:'online',deviceId:'v1-qa'});
      reply({platformCapabilities:{planMode:true,goals:true}});
      if(connections===2)ask('ticket-2');
      return;
    case 'model.list':return reply({data:[]});
    case 'conversation.list':return reply({data:rows,nextCursor:null});
    case 'conversation.resume':return offline?reply(null,'AGENT_OFFLINE'):reply({thread:{id}});
    case 'conversation.read':{
      const plan=id!=='A';
      const status=id==='B'?'inProgress':id==='C'?'interrupted':'completed';
      const turn={id:'turn-'+id,status,items:[{id:'text-'+id,type:'agentMessage',text:'History '+id+' connection '+connections}]};
      if(['C','D'].includes(id))turn.items.push({id:'proposal-'+id,type:'plan',text:'Proposal '+id});
      return reply({thread:{id,turns:[turn]},collaborationMode:plan?'plan':'default'});
    }
    case 'conversation.goal.get':{
      const value={goal:id==='A'?goal:null};
      if(holdGoal&&id==='A'){holdGoal=false;releaseGoal=()=>reply(value);return;}
      return reply(value);
    }
    default:errors.push(q.operation);return reply(null,'UNEXPECTED');
  }
}));
try {
  desktop=await startV1Desktop({port:gateway.address().port,language:en?'en':'zh-CN'});
  const {page,output}=desktop;
  page.on('pageerror',err=>errors.push(err.message));
  const button=(zh,en)=>page.getByRole('button',{name:tr(zh,en),exact:true});
  const select=id=>page.locator('[data-thread-id="'+id+'"] .conversation-select').click();
  const history=(id,n=connections)=>page.getByText('History '+id+' connection '+n,{exact:true}).waitFor();
  const card=page.locator('.user-input-questions');
  const text=card.locator('input');
  const menu=page.locator('.command-dialog');
  const tasks=menu.getByRole('option').filter({hasText:/有请求等待确认|A request needs your attention/});
  await history('A',1);
  await page.getByText(tr('目标进行中','Goal active'),{exact:true}).waitFor();
  await page.locator('.goal-status-summary').click();
  const objective=page.locator('.goal-editor-panel textarea');
  await objective.fill('Retained edit');
  holdGoal=true;
  await page.locator('.goal-save-button').click();
  await wait(()=>releaseGoal,'Goal save did not check before modifying');
  goal={...goal,status:'paused'};
  device('offline');
  await page.getByText(tr('目标·需核对','Goal · Check needed'),{exact:true}).waitFor();
  assert(await page.locator('.goal-save-button').isDisabled());
  device('online');
  await page.getByText(tr('目标已暂停','Goal paused'),{exact:true}).waitFor();
  releaseGoal();
  await page.locator('.task-control-error').waitFor();
  assert.equal(await objective.inputValue(),'Retained edit');
  await objective.press('Escape');
  assert(!calls.some(([op])=>op==='conversation.goal.set'));

  ask('ticket-1','ordinary',false);
  await page.locator('.background-notice').waitFor();
  await page.keyboard.press('Control+Alt+u');
  await tasks.waitFor();
  await tasks.click();
  await history('B',1);
  await page.locator('.composer-mode-chip.plan-chip:disabled').waitFor();
  await card.locator('.question-option').click();
  await text.fill('Draft before reconnect');
  peer.close();
  await history('B',2);
  await card.getByText(tr('已恢复问题','Question restored')).waitFor();
  await card.getByText('Pending detail').waitFor();
  assert.equal(await text.inputValue(),'Draft before reconnect');
  assert.equal(answers.length,0);
  await page.keyboard.press('Control+Alt+u');
  await tasks.waitFor();
  assert.equal(await tasks.count(),1);
  await page.keyboard.press('Escape');
  await page.screenshot({path:join(output,'task-recovered.png')});
  resolve('ticket-2','suspended');
  device('offline');
  await card.waitFor({state:'hidden'});
  device('online');
  ask('ticket-3');
  await card.getByText('Pending detail').waitFor();
  assert.equal(await text.inputValue(),'Draft before reconnect');
  await card.locator('.question-send').click();
  await wait(()=>answers.length===1,'Answer missing');
  assert.equal(answers[0].requestId,'ticket-3');
  assert.deepEqual(answers[0].result,{answers:{choice:{answers:['Project']},detail:{answers:['Draft before reconnect']}}});
  ask('private-1','secret',false);
  await card.locator('input[type=password]').fill('fictional-secret');
  resolve('private-1','suspended');
  await card.waitFor({state:'hidden'});
  ask('private-2','secret');
  await card.locator('input[type=password]').waitFor();
  assert.equal(await text.inputValue(),'');
  resolve('private-2','cancelled');
  await card.waitFor({state:'hidden'});
  await page.keyboard.press('Control+Alt+u');
  await menu.getByRole('combobox').waitFor();
  assert.equal(await tasks.count(),0);
  await page.keyboard.press('Escape');
  await select('C');await history('C');
  await page.getByText('Proposal C',{exact:true}).waitFor();
  assert.equal(await page.locator('.implement-plan-button').count(),0,'Interrupted plans must not be presented as complete');
  await select('D');await history('D');
  await page.locator('.implement-plan-button:enabled').waitFor();
  assert.equal(answers.length,1);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,native:desktop.native,en,output,checks:['no goal replay','retained edit','plan preserved','draft restored','new ticket only','secret omitted','notices retired','interrupted plan','explicit implementation']}));
} catch(error) {
  if(desktop)await desktop.page.screenshot({path:join(desktop.output,'task-failed.png')}).catch(()=>{});
  console.error(JSON.stringify({output:desktop?.output,errors,calls:calls.slice(-14)}));
  throw error;
} finally {
  await desktop?.close();
  for(const socket of gateway.clients)socket.terminate();
  await new Promise(done=>gateway.close(done));
}
