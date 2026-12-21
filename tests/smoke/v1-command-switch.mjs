// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {join} from 'node:path';
import {WebSocketServer} from 'ws';
import {startV1Desktop,respondToAgent} from '../support/v1-desktop.mjs';

const english=process.argv.includes('--en');
const t=(zh,en)=>english?en:zh;
const rows=Array.from({length:300},(_,index)=>({
  name:'Entry '+index,id:'chat-'+index,updatedAt:1760000000-index*60,
  ...(index===295?{preview:'Unique saffron marker',clientProject:{name:'Falcon',id:'project-test',revision:1,folders:['D:/sample']}}:{}),
}));
const gateway=new WebSocketServer({host:'127.0.0.1',port:0});
await once(gateway,'listening');
const pages=[],operations=[],errors=[];
const waiting=Promise.withResolvers();
let ui,desktop,fail=true;
gateway.on('connection',socket=>socket.on('message',raw=>{
  const req=JSON.parse(String(raw));
  if(respondToAgent(socket,req)||req.type!=='request')return;
  const {operation,requestId,payload={}}=req;
  operations.push(operation);
  const reply=(data,error)=>socket.send(JSON.stringify({type:'response',requestId,ok:!error,error,data}));
  const id=payload.threadId;
  switch(operation){
    case 'session.initialize':
      ui=socket;
      socket.send(JSON.stringify({type:'gateway.ready',agent:'online',deviceId:'v1-qa'}));
      return reply({userAgent:'switch-fixture'});
    case 'model.list':return reply({data:[]});
    case 'conversation.list':{
      const offset=Number(payload.cursor??0);pages.push(offset);
      const results={data:rows.slice(offset,offset+100),nextCursor:offset<200?String(offset+100):null};
      if(offset===100&&pages.length===2){waiting.resolve(()=>reply(results));return;}
      if(offset===200&&fail){fail=false;return reply(null,'Page unavailable');}
      return reply(results);
    }
    case 'conversation.resume':return reply({thread:{id}});
    case 'conversation.read':return reply({thread:{id,turns:[{id:'turn-'+id,status:'completed',
      items:[{id:'answer-'+id,type:'agentMessage',text:'History '+id}]}]}});
    default:errors.push(operation);return reply(null,'Unexpected operation');
  }
}));
try{
  desktop=await startV1Desktop({port:gateway.address().port,language:english?'en':'zh-CN'});
  const {page,output,native}=desktop;
  page.on('pageerror',e=>errors.push(e.message));
  const dialog=page.locator('.command-dialog'),search=dialog.getByRole('combobox');
  const editor=page.locator('.composer-editor');
  const selected=dialog.locator('[role=option][aria-selected=true]');
  const history=id=>page.getByText('History chat-'+id,{exact:true}).waitFor();
  const switcher=async()=>{
    await page.keyboard.press('Control+Shift+k');
    await search.waitFor();
    await dialog.getByRole('button',{name:t('对话','Chats'),exact:true,pressed:true}).waitFor();
  };
  await history(0);await editor.fill('未发送的草稿');
  await switcher();
  assert.deepEqual(pages,[0]);
  assert.equal(await dialog.getByRole('option').count(),40);
  assert.equal(await selected.getAttribute('aria-setsize'),'100');
  await search.press('PageDown');
  assert.equal(await selected.getAttribute('aria-posinset'),'41');
  await search.press('PageUp');
  await search.fill('Falcon saffron');
  await dialog.getByText(t('已加载的对话中没有匹配项','No matches in loaded chats')).waitFor();
  await search.dispatchEvent('keydown',{key:'Enter',ctrlKey:true,isComposing:true,bubbles:true});
  assert.deepEqual(pages,[0]);
  await search.press('Control+Enter');
  await dialog.getByRole('button',{name:t('停止搜索','Stop search')}).click();
  (await waiting.promise)();
  await dialog.locator('.command-scope').filter({hasText:'200'}).waitFor();
  assert.deepEqual(pages,[0,100]);
  await search.press('Control+Enter');
  await dialog.getByRole('alert').filter({hasText:'Page unavailable'}).waitFor();
  await search.press('Control+Enter');
  await selected.filter({hasText:'Entry 295'}).waitFor();
  assert.deepEqual(pages,[0,100,200,200]);
  assert.match(await selected.innerText(),/Falcon/);
  if(!native)await page.setViewportSize({width:460,height:820});
  await page.screenshot({path:join(output,'switch-old-chat.png')});
  await search.press('Enter');await history(295);
  await page.keyboard.press('Control+1');await history(0);
  assert.equal(await editor.innerText(),'未发送的草稿');
  await switcher();
  await search.press('ArrowDown');await search.press('ArrowDown');
  await selected.getByText('Entry 2',{exact:true}).waitFor();
  ui.send(JSON.stringify({type:'event',name:'turn/started',data:{threadId:'chat-5',turn:{id:'running-5',status:'inProgress'}}}));
  await dialog.getByRole('option').first().filter({hasText:t('运行中','Running')}).waitFor();
  await selected.getByText('Entry 2',{exact:true}).waitFor();
  await page.screenshot({path:join(output,'switch-running.png')});
  await search.press('Enter');await history(2);
  await page.keyboard.press('Control+1');await history(5);
  assert.deepEqual(errors,[]);
  assert(!operations.some(op=>op.startsWith('conversation.turn.')||op==='conversation.create'));
  console.log(JSON.stringify({test:'V1_COMMAND_SWITCH_OK',output,english,native,pages,
    checks:['manual page scan','IME','stop','recover page','search preview and project','draft','keyboard pages','selection stable','live order','no dispatch']}));
}catch(error){
  console.error({output:desktop?.output,pages,operations:operations.slice(-9),errors});
  await desktop?.page.screenshot({path:join(desktop.output,'failure.png')}).catch(()=>{});
  throw error;
}finally{
  await desktop?.close();
  for(const client of gateway.clients)client.terminate();
  await new Promise(done=>gateway.close(done));
}
