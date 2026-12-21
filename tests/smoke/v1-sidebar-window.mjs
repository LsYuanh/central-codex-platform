// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Real desktop renderer with a disposable, ten-page conversation fixture.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {join} from 'node:path';
import {WebSocketServer} from 'ws';
import {respondToAgent,startV1Desktop} from '../support/v1-desktop.mjs';

const projects=Array.from({length:52},(_,i)=>({
  id:'proj-'+i,name:'Group '+String(i).padStart(2,'0'),revision:1,folders:['D:/qa/'+i],
}));
const rows=Array.from({length:1000},(_,i)=>({
  id:'row-'+i,name:'Entry '+i,updatedAt:1759910000-i*60,status:{type:'idle'},
  ...(i>=800?{clientProject:projects[i<950?0:i-949]}:{}),
}));
const gateway=new WebSocketServer({host:'127.0.0.1',port:0});
await once(gateway,'listening');
const pages=[],resumed=[],errors=[];
let desktop,agent=false;
gateway.on('connection',socket=>socket.on('message',raw=>{
  const message=JSON.parse(String(raw));
  if(respondToAgent(socket,message)){agent=true;return;}
  if(message.type!=='request')return;
  const {operation,requestId,payload={}}=message;
  let data;
  switch(operation){
    case 'session.initialize': data={userAgent:'sidebar-fixture',platformCapabilities:{projects:true}};break;
    case 'model.list': data={data:[{id:'test',model:'test',displayName:'Test',isDefault:true}]};break;
    case 'project.list': data={projects};break;
    case 'conversation.list':{
      const offset=Number(payload.cursor??0);
      pages.push(offset);
      data={data:rows.slice(offset,offset+100),nextCursor:offset<900?String(offset+100):null};
      break;
    }
    case 'conversation.resume':
    case 'conversation.read':{
      if(operation==='conversation.resume')resumed.push(payload.threadId);
      data={thread:{...rows.find(row=>row.id===payload.threadId),turns:[]}};
      break;
    }
    default:errors.push(operation);
  }
  socket.send(JSON.stringify({type:'response',requestId,ok:true,data}));
}));
try{
  desktop=await startV1Desktop({port:gateway.address().port,language:process.argv.includes('--en')?'en':'zh-CN',viewport:{width:1180,height:780}});
  const {page,output,native}=desktop;
  page.on('pageerror',error=>errors.push(error.message));
  const sidebar=page.locator('.sidebar-lists');
  const search=page.locator('.thread-search input');
  const editor=page.locator('.composer-editor');
  const row=id=>sidebar.locator('[data-thread-id="row-'+id+'"]');
  const select=id=>row(id).locator('.conversation-select');
  const group=id=>sidebar.locator('[data-thread-group="proj-'+id+'"]');
  const mounted=()=>sidebar.locator('[data-thread-id]').count();
  const untilFocus=id=>page.waitForFunction(id=>document.activeElement?.closest('[data-thread-id]')?.dataset.threadId==='row-'+id,id);
  const scroll=async y=>sidebar.evaluate(async(el,y)=>{
    el.scrollTop=y<0?el.scrollHeight:y;
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
  },y);
  await row(0).waitFor({state:'attached'});
  await group(0).waitFor({state:'attached'});
  assert.deepEqual(pages,[0],'the first page must not trigger eager scans');
  const first=await mounted();
  await editor.fill('保留这份未发送的草稿');
  await search.fill('Entry');
  await search.dispatchEvent('keydown',{key:'Enter',isComposing:true,bubbles:true});
  await page.waitForTimeout(120);
  assert.deepEqual(pages,[0],'IME confirmation must not start a full scan');
  await search.press('Enter');
  await page.waitForFunction(()=>!document.querySelector('.thread-page-action')&&document.querySelector('.conversation-list')?.getAttribute('aria-busy')==='false');
  assert.deepEqual(pages,Array.from({length:10},(_,i)=>i*100));
  const loaded=await mounted();
  assert(loaded<80,'all 1000 conversations were mounted: '+loaded);
  assert(first<80,'all 100 first-page conversations were mounted: '+first);
  assert.equal(await editor.innerText(),'保留这份未发送的草稿');
  await page.screenshot({path:join(output,'sidebar-search.png')});

  // Traverse the actual scrolling viewport. Every page must be reachable,
  // including the middle of the list, without relying on hidden copies.
  const evidence=await sidebar.evaluate(async root=>{
    const seen=new Set();
    let maximum=0,frames=0;
    for(let top=0;;top+=Math.max(1,Math.floor(root.clientHeight*.8))){
      root.scrollTop=top;
      await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
      const rows=[...root.querySelectorAll('[data-thread-id]')];
      if(new Set(rows.map(row=>row.dataset.threadId)).size!==rows.length)throw Error('duplicate row');
      const box=root.getBoundingClientRect();
      maximum=Math.max(maximum,rows.length);frames++;
      for(const row of rows){
        const rect=row.getBoundingClientRect();
        if(rect.bottom<=box.top||rect.top>=box.bottom)continue;
        const item=row.closest('[role=listitem]');
        if(item?.getAttribute('aria-setsize')!=='1000'||Number(item?.getAttribute('aria-posinset'))!==Number(row.dataset.threadId.slice(4))+1)throw Error('incorrect accessible row position');
        seen.add(row.dataset.threadId);
      }
      if(root.scrollTop+root.clientHeight>=root.scrollHeight-1)break;
      if(frames>200)throw Error('scroll did not reach the final item');
    }
    return {unique:seen.size,maximum,frames};
  });
  assert.equal(evidence.unique,1000);
  assert(evidence.maximum<80);
  await select(999).focus();
  await page.keyboard.press('Home');await untilFocus(0);
  await page.keyboard.press('End');await untilFocus(999);
  await page.keyboard.press('ArrowUp');await untilFocus(998);
  await page.keyboard.press('Tab');
  assert(await row(998).locator('.conversation-actions button').evaluate(el=>el===document.activeElement));
  await page.keyboard.press('ArrowDown');
  await page.getByRole('menu').waitFor();
  await scroll(0);
  await page.keyboard.press('Escape');
  assert(await row(998).locator('.conversation-actions button').evaluate(el=>el===document.activeElement));
  await page.keyboard.press('Tab');await untilFocus(999);
  await page.keyboard.press('Enter');
  await row(999).locator('[aria-current=page]').waitFor({state:'attached'});
  assert.equal(resumed.at(-1),'row-999');

  await search.fill('');
  await group(0).locator('.project-show-more').click();
  assert.equal(await group(0).locator('.project-show-more').getAttribute('aria-expanded'),'true');
  assert(await sidebar.locator('.project-group').count()<30,'unseen projects must unmount');
  await select(800).focus();
  await page.keyboard.press('End');await untilFocus(949);
  assert(await mounted()<80,'expanding a large project must not mount everything');
  await page.screenshot({path:join(output,'sidebar-expanded.png')});
  await page.keyboard.press('Home');await untilFocus(800);
  await scroll(0);
  await group(0).locator('.project-select').click();
  await group(1).locator('.project-row').hover();
  await group(1).locator('[aria-haspopup=dialog]').click();
  await page.locator('.project-popover button[aria-pressed=false]').click();
  await page.keyboard.press('Escape');
  assert.equal(await sidebar.locator('.project-group').first().getAttribute('data-thread-group'),'proj-1');
  await group(0).locator('.project-select').click();
  const drag=async(cancel)=>{
    const from=await select(800).boundingBox(),to=await group(1).locator('.project-row').boundingBox();
    await page.mouse.move(from.x+65,from.y+from.height/2);
    await page.mouse.down();
    await page.mouse.move(to.x+65,to.y+to.height/2,{steps:12});
    if(cancel)await page.keyboard.press('Escape');
    await page.mouse.up();
  };
  await drag(true);
  assert.equal(await group(0).locator('[data-thread-id="row-800"]').count(),1);
  await drag(false);
  await group(1).locator('[data-thread-id="row-800"]').waitFor();
  await scroll(-1);
  await select(799).waitFor();
  await select(799).click();
  await row(799).locator('[aria-current=page]').waitFor({state:'attached'});
  assert.equal(resumed.at(-1),'row-799');
  await page.screenshot({path:join(output,'sidebar-recent.png')});
  if(!native){
    // A convertible can switch to touch without restarting the application.
    const device=await page.context().newCDPSession(page);
    await device.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
    await page.waitForFunction(()=>matchMedia('(pointer:coarse)').matches);
    await page.setViewportSize({width:460,height:790});
    await page.locator('.sidebar-toggle').click();
    await search.fill('Entry');
    await scroll(44*400);
    await select(400).waitFor();
    assert.equal(Math.round((await select(400).boundingBox()).height),44);
    const at=await select(400).boundingBox(),box=await sidebar.boundingBox();
    assert(at.y>=box.y&&at.y+at.height<=box.y+box.height,'coarse pointer geometry must match the actual scroll position');
    await select(400).focus();
    await page.keyboard.press('End');await untilFocus(999);
    assert(await sidebar.evaluate(root=>{
      const box=root.getBoundingClientRect();
      return [...root.querySelectorAll('[data-thread-id]')].filter(row=>{
        const rect=row.getBoundingClientRect();
        return rect.bottom>box.top&&rect.top<box.bottom;
      }).length>=Math.floor(box.height/44);
    }),'End must render a full viewport before focusing the final item');
    await page.screenshot({path:join(output,'sidebar-touch.png')});
    await device.detach();
  }
  if(native)assert(agent);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({test:'V1_SIDEBAR_WINDOW_OK',native,output,pages:pages.length,first,loaded,...evidence}));
} catch(error) {
  console.error({output:desktop?.output,pages,resumed,errors});
  if(desktop)await desktop.page.screenshot({path:join(desktop.output,'failure.png'),timeout:2000}).catch(()=>{});
  throw error;
} finally {
  await desktop?.close();
  for(const client of gateway.clients)client.terminate();
  await new Promise(done=>gateway.close(done));
}
