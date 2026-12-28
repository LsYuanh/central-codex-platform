// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Keep the QA CA out of the OS trust store. Playwright forwards same-origin
// traffic to Node HTTPS with the test CA and normal hostname verification.
import {chromium} from 'playwright';
import {request} from 'node:https';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';

const {origin, ca, exe, root, password} = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(new URL(origin).hostname, 'localhost');
function local(method, path, body) {
  const response = spawnSync(exe, ['request', root], {
    input: JSON.stringify({command:'management', method, path, body}),
    encoding:'utf8', windowsHide:true, timeout:15000,
  });
  assert.equal(response.status, 0);
  return JSON.parse(response.stdout).result;
}
const browser = await chromium.launch({headless:true, channel:process.platform === 'win32' ? 'msedge' : undefined});
try {
  const context = await browser.newContext();
  let renewals = 0;
  await context.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/transport-qa') return route.fulfill({contentType:'text/html',body:'<!doctype html><title>QA</title>'});
    if (url.pathname === '/management/v1/sessions/renew') renewals++;
    const headers = await req.allHeaders();
    const response = await new Promise((resolve,reject) => {
      const call = request(url, {family:4,ca,method:req.method(),headers,timeout:12000}, resolve);
      call.on('error',reject).on('timeout',()=>call.destroy(Error('HTTPS_TIMEOUT')));
      call.end(req.postDataBuffer());
    });
    assert.equal(response.socket.authorized,true);
    const chunks = [];
    // Playwright route.fulfill buffers the body. Deliver one real SSE frame
    // per reconnect here; the independent Rust test holds a live stream open.
    for await (const chunk of response) {
      chunks.push(chunk);
      if(url.pathname.endsWith('/events')&&Buffer.concat(chunks).includes('\n\n'))break;
    }
    const out = {...response.headers};
    delete out['transfer-encoding'];
    if (out['set-cookie']) out['set-cookie'] = out['set-cookie'].join('\n');
    await route.fulfill({status:response.statusCode,headers:out,body:Buffer.concat(chunks)});
  });
  async function open() {
    const tab = await context.newPage();
    await tab.goto(origin+'/transport-qa');
    await tab.evaluate(async () => {window.api = await import('/management.js');});
    return tab;
  }
  const first = await open();
  const application = await first.evaluate(()=>window.api.enroll());
  const [record] = local('GET','/admin-devices');
  assert.equal(application.phrase,record.phrase);
  local('POST','/enrollments/'+record.deviceId+'/decision',{approve:true,phrase:record.phrase});
  await first.evaluate(p=>window.api.login(p), password);
  assert.equal(await first.evaluate(()=>document.cookie),'');
  assert.equal(await first.evaluate(()=>new Promise(resolve=>{
    const db = indexedDB.open('yuanzhou-management');
    db.onsuccess=()=>{
      const get = db.result.transaction('identity').objectStore('identity').get('browser');
      get.onsuccess=()=>resolve(get.result.privateKey.extractable);
    };
  })),false);
  await first.close();
  await context.clearCookies({name:'__Host-yz-access'});
  const tabs = await Promise.all([open(),open()]);
  const states = await Promise.all(tabs.map(t=>t.evaluate(()=>window.api.connect())));
  assert.deepEqual(states.map(s=>s.business),['stopped','stopped']);
  assert.equal(renewals,1);
  const [tab] = tabs;
  const operation = await tab.evaluate(owner=>window.api.change('/service/start',{
    requestId:'browser-qa',managementGeneration:owner,expectedServiceInstance:null,expectedRevision:1,profileId:'approved-default',
  }),states[0].owner);
  assert.ok(operation.operationId);
  const audit = local('GET','/audit');
  assert.ok(audit.some(e=>e.action==='start' && e.target===operation.operationId));
  await tab.evaluate(()=>window.api.logout());
  await assert.rejects(tabs[1].evaluate(()=>window.api.connect()), /AUTH_REQUIRED/);
  await tab.evaluate(p=>window.api.login(p), password);
  local('POST','/admin-devices/'+record.deviceId+'/revoke',{});
  await assert.rejects(tab.evaluate(()=>window.api.connect()), /AUTH_REQUIRED/);
  console.log('Browser key, approval, cookie rotation across tabs, operations, logout and revocation passed');
  if(process.env.CENTRAL_P3_UI==='1'){
    for(const t of tabs)await t.close();
    const {verify}=await import('./central-management-ui.mjs');
    await verify({context,local,origin,password,root});
  }
} finally {
  await browser.close();
}
