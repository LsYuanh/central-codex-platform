// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Real desktop UI, isolated gateway fixture. No account, Agent or central data.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { respondToAgent, startV1Desktop } from '../support/v1-desktop.mjs';

const gateway = new WebSocketServer({host:'127.0.0.1', port:0});
await once(gateway, 'listening');
const calls = [], errors = [];
let socket, desktop, heldRead, offline = false, submission, sends = 0, connections = 0;
const ids = ['A','B','empty','missing'];
const rows = ids.map((id,i) => ({id, name:'Fixture '+id, updatedAt:1758540000-i*60}));
const send = (peer, data) => peer.send(JSON.stringify(data));
const wait = async (check, message) => {
  for (let i=0; i<150; i++) { if (check()) return; await delay(50); }
  assert.fail(message);
};
gateway.on('connection', peer => {
  peer.on('message', raw => {
    const q = JSON.parse(String(raw));
    if (respondToAgent(peer,q) || q.type !== 'request') return;
    const id = q.payload?.threadId;
    calls.push([q.operation, id]);
    const reply = (data, error) => send(peer, {type:'response',requestId:q.requestId,ok:!error,data,error});
    switch (q.operation) {
      case 'session.initialize':
        socket = peer;
        connections++;
        send(peer,{type:'gateway.ready',agent:offline?'offline':'online',deviceId:'v1-qa'});
        return reply({platformCapabilities:{}});
      case 'model.list': return reply({data:[]});
      case 'conversation.list': return reply({data:rows, nextCursor:null});
      case 'conversation.resume':
        if (offline) return reply(null,'AGENT_OFFLINE');
        if (id === 'empty') return reply(null,'THREAD_EMPTY_HISTORY');
        if (id === 'missing') return reply(null,'THREAD_HISTORY_UNAVAILABLE');
        return reply({thread:{id}});
      case 'conversation.read': {
        const value = {thread:{id,turns:[{id:'t-'+id,status:'completed',items:[
          {id:'m-'+id,type:'agentMessage',text:'History '+id+' version '+connections},
        ]}]}, attachmentSubmissions: submission && id === 'A' ? [submission] : []};
        if (id === 'B' && !heldRead) { heldRead = () => reply(value); return; }
        return reply(value);
      }
      case 'conversation.turn.create':
        sends++;
        submission = {clientMessageId:q.payload.clientMessageId,content:q.payload.input[0].text,attachments:[],kind:'start',status:'unknown'};
        peer.close(); // acceptance unknown, reconnect must not replay this message
        return;
      case 'conversation.message.status': return reply(submission);
      default: errors.push('Unexpected operation '+q.operation); return reply(null,'UNEXPECTED');
    }
  });
});

try {
  desktop = await startV1Desktop({port:gateway.address().port});
  const {page} = desktop;
  page.on('pageerror', err => errors.push(err.message));
  const choose = id => page.locator(`[data-thread-id="${id}"] .conversation-select`).click();
  const editor = page.locator('.composer-editor');
  const submit = page.locator('.send-button[type="submit"]');
  const notice = state => page.locator(`[data-recovery="${state}"]`);
  await page.getByText('History A version 1').waitFor();
  await editor.fill('保留 A 的草稿');
  await choose('B');
  await wait(() => heldRead, 'manual selection never read B');
  await editor.fill('保留 B 的草稿');
  assert(await submit.isDisabled());
  await editor.press('Enter');
  assert.equal(sends,0);
  await choose('A');
  await notice('restoring').waitFor({state:'hidden'});
  heldRead();
  await page.getByText('History A version 1').waitFor();
  assert.equal(await editor.textContent(),'保留 A 的草稿');
  assert.equal(await page.getByText('History B version 1').count(),0);

  const before = connections;
  await submit.click();
  await wait(() => connections > before, 'transport did not reconnect');
  await page.getByText('History A version '+connections).waitFor();
  const reconcile = page.getByRole('button',{name:'核对历史', exact:true});
  await reconcile.waitFor();
  assert.equal(sends,1);
  assert.equal(await editor.textContent(),'保留 A 的草稿');
  assert(await submit.isDisabled());
  assert(calls.filter(([op,id]) => op==='conversation.resume' && id==='A').length >= 3);
  submission.status = 'sent'; submission.turnId = 't-A';
  await reconcile.click();
  await reconcile.waitFor({state:'hidden'});
  await notice('restoring').waitFor({state:'hidden'});
  assert.equal(await editor.textContent(),'');

  offline = true;
  send(socket,{type:'device.status',agent:'offline'});
  await choose('B');
  await notice('offline').waitFor();
  await page.getByText('History B version '+connections).waitFor();
  assert(await submit.isDisabled());
  assert.equal(await editor.textContent(),'保留 B 的草稿');
  offline = false;
  send(socket,{type:'device.status',agent:'online'});
  await page.locator('.send-button[type="submit"]:enabled').waitFor();

  await choose('missing');
  await notice('missing').waitFor();
  assert.equal(await page.getByText('保留草稿另开对话').count(),0);
  await choose('empty');
  await notice('empty').waitFor();
  await editor.fill('等待明确确认');
  await page.getByRole('button',{name:'保留草稿另开对话'}).click();
  await page.locator('.send-button[type="submit"]:enabled').waitFor();
  assert.equal(await editor.textContent(),'等待明确确认');
  assert.equal(sends,1);
  assert(!calls.some(([op]) => op==='conversation.create'));
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,native:desktop.native,connections,sends,checks:['late read','draft','reconnect','pending receipt','agent','missing history','empty chat']}));
} catch (error) {
  if (desktop) await desktop.page.screenshot({path:join(desktop.output,'recovery-failed.png')}).catch(()=>{});
  console.error(JSON.stringify({output:desktop?.output,calls:calls.slice(-18),errors}));
  throw error;
} finally {
  await desktop?.close();
  for (const peer of gateway.clients) peer.terminate();
  await new Promise(done => gateway.close(done));
}
