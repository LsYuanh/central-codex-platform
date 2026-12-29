// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// A fresh browser profile per isolated test run, never an existing browser.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startV1Agent } from '../support/v1-agent.mjs';
import { startBrowserFixture, temporaryBrowserStore } from './v1-browser-fixture.mjs';

const store=await temporaryBrowserStore();
const agent=await startV1Agent({env:store.env});
const site=await startBrowserFixture();
const {url}=site;
const visible=process.argv.includes('--visible');
function assertStopped(pid) {
  assert(Number.isSafeInteger(pid) && pid>1);
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'},'Only the fixture browser must exit');
}
const run=(action,params={},options)=>agent.call('browser',action,{...params,confirmed:true},options);
const target=page=>({sessionId:page.sessionId,generation:page.generation});
const element=(page,label)=>{const row=page.page.elements.find(e=>e.label===label);assert(row,'Expected element '+label);return row.ref;};
const inspect=async(page,expected,options)=>{
  let latest;
  for(let i=0;i<25;i++){
    latest=await run('inspect',target(page),options);
    if(!expected||latest.page.text.includes(expected))return latest;
    await delay(100);
  }
  throw Error('Missing page text '+expected);
};
try {
  await assert.rejects(agent.call('browser','open',{url}),/CONFIRM_REQUIRED/);
  await assert.rejects(run('fetch',{url:'file:///etc/hosts'}),/HTTP_URL_REQUIRED/);
  await assert.rejects(run('fetch',{url:url+'?access_token=ignored'}),/MANUAL_LOGIN/);
  await assert.rejects(run('fetch',{url:url+'#code=ignored'}),/MANUAL_LOGIN/);
  const fetch=await run('fetch',{url});
  assert.equal(fetch.origin,'deviceNetwork'); assert(fetch.text.includes('本机浏览器验收'));
  assert(!fetch.text.includes('localStorage'));
  const search=await run('search',{query:'中文',provider:'custom',endpoint:url+'search'});
  assert.deepEqual(search.sources,[{title:'Fixture result',url:url+'two'}]);
  assert(site.requests.some(request=>request.path==='/search' && request.query==='中文'));
  const redirect=await run('fetch',{url:url+'redirect'});
  assert.equal(redirect.redirectTo,url+'two');
  assert(!site.requests.some(r=>r.path==='/two'));
  const save={url:url+'bytes',savePath:'local-download.bin'};
  await run('download',save);
  assert.deepEqual(await readFile(join(agent.root,save.savePath)),Buffer.from([0,1,2,3,4,255]));
  await assert.rejects(run('download',save),/DESTINATION_EXISTS/);
  console.log('PASS local fetch/search, explicit redirect and no-overwrite download');

  const status=await run('status');
  assert(status.browsers.length>0,'A fixture browser is required');
  const visits=()=>site.requests.filter(r=>r.path==='/'&&r.method==='GET').length;
  const before=visits();
  const first=await run('open',{url,visible});
  assert.equal(first.sourceUrl,url);
  assert.equal(first.origin,'deviceBrowser');
  assert.equal(visits(),before+1,'Automatic selection must not repeat a navigation');
  if(process.platform==='win32'&&status.browsers[0]==='edge'&&first.browser==='chrome'){
    // A broken pipe may recover on a later launch. It must never silently
    // select the already-working Chrome for a specifically selected Edge.
    const specific=await run('open',{url,visible:false,browser:'edge',profile:'explicit'}).catch(error=>{
      assert.equal(error.code,'BROWSER_TARGET_GONE');
      assert.equal(visits(),before+1,'Lost startup pipe must not send the URL');
    });
    if(specific){
      assert.equal(specific.browser,'edge');
      await run('close',target(specific));
    }
    console.log('PASS automatic browser recovery before navigation and explicit browser selection');
  }
  const other={threadId:'other-owner'};
  await assert.rejects(run('inspect',target(first),other),/TARGET_GONE/);
  let page=await inspect(first,'本机浏览器验收');
  const field=element(page,'文本框');
  await run('click',{...target(first),ref:element(page,'替换元素')});
  await assert.rejects(run('fill',{...target(first),ref:field,text:'not written'}),/STALE_ELEMENT/);
  page=await inspect(first);
  await run('fill',{...target(first),ref:element(page,'文本框'),text:'远舟'});
  await run('click',{...target(first),ref:element(page,'应用文字')});
  page=await inspect(first,'收到 远舟');
  await run('click',{...target(first),ref:element(page,'尝试未授权提交')});
  assert(!site.requests.some(r=>r.path==='/post'));
  await assert.rejects(run('click',{...target(first),ref:element(page,'提交本机表单')}),/SUBMIT_CONFIRM/);
  await run('click',{...target(first),ref:element(page,'设置本机标记')});
  assert((await run('scroll',{...target(first),dy:400})).position.y>0);
  await run('scroll',{...target(first),dy:-400});
  await inspect(first,'Saved local label');
  console.log('PASS DOM references, local input, click, explicit submit policy and scroll');

  const {capture}=await run('capture',target(first));
  assert(capture.width>100&&capture.height>100);
  const mark={...target(first),captureId:capture.id,version:capture.version,marks:[{x:0.1,y:0.1,width:0.5,height:0.3,label:'Review'}]};
  const saved=await run('annotate',{...mark,savePath:'annotated.png'});
  assert.equal(saved.capture.version,2);
  assert.equal(saved.capture.capturedAt,capture.capturedAt);
  assert.equal(saved.capture.marks[0].label,'Review');
  assert.deepEqual(await readFile(join(agent.root,'annotated.png')),Buffer.from(saved.capture.dataBase64,'base64'));
  await assert.rejects(run('annotate',mark),/STALE_CAPTURE/);
  console.log('PASS versioned screenshots, local annotations and save');

  page=await inspect(first);
  const second=await run('click',{...target(first),ref:element(page,'下一页')});
  await inspect(second,'Second local page');
  await assert.rejects(run('inspect',target(first)),/STALE_PAGE/);
  const back=await run('back',target(second));
  await inspect(back,'Saved local label');
  const forward=await run('forward',target(back));
  await inspect(forward,'Second local page');
  const form=await inspect(await run('navigate',{...target(forward),url}),'Saved local label');
  const submission={...target(form),ref:element(form,'提交本机表单'),allowSubmit:true};
  const accepted=await run('click',submission);
  await inspect(accepted,'Accepted fixture form');
  await assert.rejects(run('click',submission),/STALE_PAGE/);
  assert.equal(site.requests.filter(r=>r.path==='/post'&&r.method==='POST').length,1);
  const login=await run('navigate',{...target(accepted),url:url+'login'});
  const privatePage=await inspect(login);
  assert(privatePage.page.sensitive&&privatePage.page.text==='');
  await assert.rejects(run('capture',target(login)),/MANUAL_LOGIN/);
  await assert.rejects(run('fill',{...target(login),ref:element(privatePage,'Private field'),text:'dummy'}),/MANUAL_LOGIN/);
  if(visible){
    const handoff=await run('takeover',target(login));
    assert(handoff.paused);
    await assert.rejects(run('inspect',target(handoff)),/TAKEOVER_ACTIVE/);
    const resumed=await run('resume',target(handoff));
    assert(!resumed.paused);
    await run('close',target(resumed));
  } else {
    await assert.rejects(run('takeover',target(login)),/VISIBLE_REQUIRED/);
    await run('close',target(login));
  }
  console.log('PASS history, stale generation, private login and takeover policy');
  assertStopped(first.processId);
  const reopened=await run('open',{url,visible:false});
  await inspect(reopened,'Saved local label');
  const different=await run('open',{url,visible:false},other);
  await inspect(different,'No local label',other);
  await run('close',target(different),other);
  assertStopped(different.processId);
  await agent.disconnect();
  assertStopped(reopened.processId);
  assert.equal((await run('status')).sessions.length,0);
  await assert.rejects(run('inspect',target(reopened)),/TARGET_GONE/);
  console.log(JSON.stringify({ok:true,product:first.browser,visible,output:agent.output,checks:['persistent profile','owner isolation','Agent disconnect']}));
} catch(error) {
  console.error('Browser fixture failed',error.message);
  throw error;
} finally {
  for (const page of (await run('status').catch(()=>({sessions:[]}))).sessions) {
    await run('close',target(page)).catch(()=>{});
  }
  await agent.close();
  await site.close();
  await store.close();
}
