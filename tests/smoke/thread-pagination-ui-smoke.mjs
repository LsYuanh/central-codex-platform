// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Exercises the real desktop UI in Edge or in the isolated V1 Tauri harness.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { startV1Desktop, respondToAgent } from '../support/v1-desktop.mjs';

const english = process.argv.includes('--en');
const label = (zh, en) => english ? en : zh;
const project = { id: 'p', name: '设计项目', folders: ['C:\\qa'], revision: 1 };
const rows = Array.from({ length: 205 }, (_, i) => ({
  id: 't-' + i, name: '对话 ' + i, updatedAt: 1759910000 - i * 60, status: { type: 'idle' },
  ...(i === 204 ? { clientProject: project, preview: 'Mango compass' } : {}),
}));
const gateway = new WebSocketServer({ host: '127.0.0.1', port: 0 });
await new Promise(done => gateway.once('listening', done));
const calls = [], unexpected = [], errors = [];
let desktop, mode = 'normal', pending, session, sequence = 0, agentConnected = false;
const emit = (name, data) => session.send(JSON.stringify({ type: 'event', eventType: 'codex.notification', sequence: ++sequence, name, data }));
gateway.on('connection', socket => socket.on('message', raw => {
  const request = JSON.parse(String(raw));
  if (respondToAgent(socket, request)) { agentConnected = true; return; }
  if (request.type !== 'request') return;
  const { operation, payload = {}, requestId } = request;
  let data = {}, error;
  const reply = () => socket.send(JSON.stringify({ type: 'response', requestId, ok: !error, ...(error ? { error } : { data }) }));
  switch (operation) {
    case 'session.initialize':
      session = socket;
      data = { userAgent: 'pagination-ui-fixture', platformCapabilities: { projects: true } };
      break;
    case 'model.list': data = { data: [{ id: 'fixture', model: 'fixture', displayName: 'Fixture', isDefault: true }] }; break;
    case 'project.list': data = { projects: [project] }; break;
    case 'conversation.list': {
      if (payload.archived) { data = { data: [] }; break; }
      const cursor = payload.cursor ?? 'start';
      calls.push(cursor);
      if (cursor === 'start') data = { data: rows.slice(0, 100), nextCursor: 'empty' };
      else if (cursor === 'empty') data = { data: [], nextCursor: 'middle' };
      else if (cursor === 'middle') {
        // An old gateway may repeat a cached item on every page.
        data = { threads: [{ ...rows[0], name: 'stale' }, ...rows.slice(100, 200)], nextCursor: 'end' };
        if (mode === 'failure') error = 'Temporary page failure';
        if (mode === 'cycle') data.nextCursor = 'middle';
      } else if (cursor === 'end') data = { data: rows.slice(200), nextCursor: null };
      else unexpected.push(cursor);
      if ((mode === 'hold-middle' && cursor === 'middle') || (mode === 'hold-refresh' && cursor === 'start')) {
        pending = reply;
        return;
      }
      break;
    }
    case 'conversation.resume':
    case 'conversation.read': data = { thread: { id: payload.threadId, turns: [], status: { type: 'idle' } } }; break;
    default: unexpected.push(operation); error = 'Unexpected fixture operation';
  }
  reply();
  if (operation === 'session.initialize') emit('device/status', { agent: 'online', deviceId: 'v1-qa' });
}));
async function held() {
  const end = Date.now() + 5000;
  while (!pending && Date.now() < end) await delay(20);
  assert(pending, 'expected a held fixture response');
  const reply = pending;
  pending = undefined;
  return reply;
}
try {
  desktop = await startV1Desktop({ port: gateway.address().port, language: english ? 'en' : 'zh-CN' });
  const { page, output, native } = desktop;
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); });
  const button = name => page.getByRole('button', { name, exact: true });
  const load = button(label('加载更多对话', 'Load more chats'));
  const refresh = button(label('刷新对话', 'Refresh chats'));
  const scan = button(label('搜索全部对话', 'Search all chats'));
  const search = page.getByRole('searchbox', { name: label('搜索对话', 'Search chats') });
  const editor = page.locator('[contenteditable="true"]');
  const items = page.locator('.sidebar-lists .conversation-item');
  const active = page.locator('[data-thread-id="t-0"].active');
  // Logical set sizes include offscreen items, while the DOM stays bounded.
  const count = n => page.waitForFunction(expected =>
    [...document.querySelectorAll('.sidebar-lists [data-thread-count]')].reduce((total,list)=>total+Number(list.dataset.threadCount),0)===expected,n);
  await active.waitFor({ state: 'attached' });
  await count(100);
  await editor.fill('未提交的草稿');
  assert.deepEqual(calls, ['start'], 'connection must not request a second page or refresh twice');
  await page.screenshot({ path: join(output, 'first-page.png') });
  mode = 'failure';
  await load.click();
  await page.getByRole('alert').filter({ hasText: 'Temporary page failure' }).waitFor();
  await count(100);
  assert.equal(await editor.innerText(), '未提交的草稿');
  mode = 'normal';
  await load.click();
  await count(200);
  assert.deepEqual(calls, ['start', 'empty', 'middle', 'middle']);
  assert.equal(await active.locator('strong').textContent(), '对话 0');
  const ids=await page.locator('.sidebar-lists').evaluate(async root=>{
    const seen=new Set();
    for(let top=0;;top+=Math.max(1,Math.floor(root.clientHeight*.8))){
      root.scrollTop=top;
      await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
      const mounted=[...root.querySelectorAll('[data-thread-id]')].map(row=>row.dataset.threadId);
      if(new Set(mounted).size!==mounted.length)throw Error('duplicate conversation in viewport');
      for(const id of mounted)seen.add(id);
      if(root.scrollTop+root.clientHeight>=root.scrollHeight-1)break;
    }
    return [...seen];
  });
  assert.deepEqual(new Set(ids),new Set(rows.slice(0,200).map(item=>item.id)));
  await search.fill('MaNgO');
  await count(0);
  await scan.click();
  await count(1);
  assert.equal(await items.first().getAttribute('data-thread-id'), 't-204');
  assert.equal(calls.at(-1), 'end');
  await page.screenshot({ path: join(output, 'search-all.png') });
  await search.fill('t-204');
  await count(1);
  await search.fill('对话 204');
  await count(1);
  await search.fill('');
  await count(205);
  assert.equal(await page.locator('.project-threads [data-thread-id="t-204"]').count(), 1);
  mode = 'hold-refresh';
  await refresh.click();
  const release = await held();
  emit('turn/started', { threadId: 't-0', turn: { id: 'fixture-turn', status: 'inProgress' } });
  await active.locator('.conversation-loading').waitFor({ state: 'attached' });
  release();
  await count(100);
  assert.equal(await active.locator('.conversation-loading').count(), 1, 'late page overwrote newer turn event');
  emit('turn/completed', { threadId: 't-0', turn: { id: 'fixture-turn', status: 'completed', items: [] } });
  await active.locator('.conversation-loading').waitFor({ state: 'detached' });
  mode = 'hold-middle';
  await search.fill('Mango');
  await scan.click();
  const finish = await held();
  await button(label('停止搜索', 'Stop search')).click();
  finish();
  await page.waitForFunction(() => document.querySelector('.conversation-list')?.getAttribute('aria-busy') === 'false');
  assert.equal(calls.at(-1), 'middle', 'stopping should prevent fetching the next page');
  await search.fill('');
  await count(200);
  mode = 'cycle';
  await refresh.click();
  await count(100);
  await load.click();
  await page.getByRole('alert').filter({ hasText: /分页异常|pagination error/i }).waitFor();
  await count(100);
  assert.equal(await editor.innerText(), '未提交的草稿');
  mode = 'normal';
  await refresh.click();
  await page.getByRole('alert').filter({ hasText: /分页异常|pagination error/i }).waitFor({ state: 'hidden' });
  await count(100);
  assert.equal(await active.count(), 1);
  await load.click();
  await count(200);
  await load.click();
  await count(205);
  assert.equal(await load.count(), 0);
  if (native) assert(agentConnected, 'Native fixture should have received a Local Agent handshake');
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ test: 'THREAD_PAGINATION_UI_OK', native, english, output, calls }));
} catch (error) {
  if (desktop) {
    console.log(JSON.stringify({ output: desktop.output, calls, unexpected, errors }));
    await desktop.page.screenshot({ path: join(desktop.output, 'failure.png') }).catch(() => {});
  }
  throw error;
} finally {
  await desktop?.close();
  for (const socket of gateway.clients) socket.terminate();
  await new Promise(done => gateway.close(done));
}
