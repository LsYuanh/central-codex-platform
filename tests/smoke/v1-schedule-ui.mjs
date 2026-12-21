// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// In-memory schedule coordinator and fixed synthetic clock, no OS automation,
// real user credentials, production connection, or live model invocation.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {once} from 'node:events';
import {WebSocketServer} from 'ws';
import {startV1Desktop,respondToAgent} from '../support/v1-desktop.mjs';
import {ScheduleCoordinator} from '../../services/central-gateway/dist/schedules.js';

const english=process.argv.includes('--en'),tr=(zh,en)=>english?en:zh;
const server=new WebSocketServer({host:'127.0.0.1',port:0});
await once(server,'listening');
const principal={userId:'v1-qa',deviceId:'v1-qa'};
const root='schedule-owner';
const catalog={revision:'one',generation:1,capabilities:[{id:'schedules',version:1,operations:['list','save','run','read','cancel','preview','reconcile','pause','resume','remove'],
  state:'ready',executionTarget:'central',implementation:'platform',unavailable:{}}]};
const records=new Map(),requests=[],errors=[];
let ui,desktop,seq=0;
function event(name,data) {
  if(ui?.readyState===1)ui.send(JSON.stringify({type:'event',eventType:'codex.notification',name,data,sequence:++seq}));
}
const coordinator=new ScheduleCoordinator({
  extensions:{},persist(){},notify(_owner,run){event('schedule/changed',{threadId:root,runId:run.id,status:run.status});},
  async authorize(actor,threadId,model,readOnly,skills) {
    return {...actor,threadId,model:model??'test',permission:'ask',readOnly,skills,deviceKey:'fixture',directory:'D:/QA'};
  },
  available:()=>({client:principal}),
  async launch(_client,run,guard) {
    guard();
    records.set(run.id,{id:'task',threadId:'executing',status:'running',changedFiles:[]});
  },
  observe:run=>records.get(run.id),
  cancel:run=>{records.get(run.id).status='stopped';},
  async reconcile(){},
},()=>Date.UTC(2026,2,1));

server.on('connection', socket=>socket.on('message',async raw=>{
  const frame=JSON.parse(String(raw));
  if(respondToAgent(socket,frame)||frame.type!=='request')return;
  const {operation,requestId,payload={}}=frame;
  requests.push({operation,...payload});
  let data={},error;
  try {
    switch(operation){
      case 'session.initialize': ui=socket;data={userAgent:'schedule-UI-fixture',platformCapabilities:{catalog}};break;
      case 'capability.list':data=catalog;break;
      case 'model.list':data={data:[{id:'test',model:'test',displayName:'Test',isDefault:true}]};break;
      case 'conversation.list':data={data:payload.archived?[]:[{id:root,name:'Daily QA',updatedAt:1760000000,status:{type:'idle'}}]};break;
      case 'conversation.read':
      case 'conversation.resume':data={thread:{id:payload.threadId,name:'Daily QA',turns:[],status:{type:'idle'}}};break;
      case 'schedule.action':data=await coordinator.action(principal,payload);break;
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
  await page.locator('[data-feature="schedules"]').click();
  const panel=page.locator('.sch-panel');
  const button=(zh,en)=>panel.getByRole('button',{name:tr(zh,en),exact:true});
  const field=(zh,en)=>panel.getByLabel(tr(zh,en),{exact:true});
  const save=button('保存日程','Save schedule');
  await button('新建日程','New schedule').click();
  await field('名称','Name').fill('Synthetic report');
  await field('任务指令','Instructions').fill('Check the fixture only');
  await field('时区','Time zone').fill('Asia/Shanghai');
  await field('频率','Frequency').selectOption('weekly');
  await button('三','Wed').click();
  await button('预览触发时间','Preview times').click();
  await panel.locator('.sch-times').waitFor();
  assert.equal(await panel.locator('.sch-times > div').count(),5);
  assert.equal(records.size,0);
  await page.screenshot({path:join(output,'schedule-preview.png')});
  await save.click();
  await panel.getByText('Synthetic report',{exact:true}).waitFor();
  assert.equal(requests.find(r=>r.action==='save').enabled,false);
  assert.deepEqual(requests.find(r=>r.action==='save').rule.days,[1,3]);
  assert.equal(records.size,0);
  await button('立即运行','Run now').click();
  await panel.getByText(tr('执行中','Running'),{exact:true}).waitFor();
  assert.equal(records.size,1);
  const [task]=records.values();
  Object.assign(task,{status:'completed',result:'Verified report',outputs:[{id:'doc',name:'File',status:'saved',path:'D:/QA/report.txt'}]});
  coordinator.tick();
  await panel.getByText('Verified report',{exact:true}).waitFor();
  assert(await panel.getByText('D:/QA/report.txt',{exact:false}).count());
  await page.screenshot({path:join(output,'schedule-inbox.png')});
  await button('日程 · 1','Schedules · 1').click();
  await button('编辑','Edit').click();
  await field('名称','Name').fill('Updated fixture');
  await field('启用定时触发','Enable scheduled runs').check();
  assert(await save.isDisabled(),'preview required before a timed save');
  await button('预览触发时间','Preview times').click();
  await save.click();
  await panel.getByText('Updated fixture',{exact:true}).waitFor();
  await button('暂停','Pause').click();
  await button('保留执行','Keep active runs').click();
  await panel.getByText(tr('已暂停','Paused'),{exact:true}).waitFor();
  await button('删除','Delete').click();
  await button('一并停止','Stop active runs').click();
  await button('日程 · 0','Schedules · 0').waitFor();
  if(!native)await page.setViewportSize({width:790,height:750});
  assert(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth+2));
  assert.equal(records.size,1);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,native,english,output,checks:['preview','weekdays','manual','live status','inbox','edit','pause','delete']}));
} catch(error){
  console.error(JSON.stringify({output:desktop?.output,errors,calls:requests.map(c=>c.action??c.operation)}));
  await desktop?.page.screenshot({path:join(desktop.output,'schedule-failure.png'),timeout:2000}).catch(()=>{});
  throw error;
} finally {
  await desktop?.close();
  for(const socket of server.clients)socket.terminate();
  await new Promise(done=>server.close(done));
}
