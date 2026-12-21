// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Real PTY through the compiled Agent. Every child and log belongs to this fixture.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startV1Agent } from '../support/v1-agent.mjs';

const windows = process.platform === 'win32';
const agent = await startV1Agent();
const call = (action,params,options) => agent.call('terminal',action,params,options);
const open = (command, options) => call('open',{command,confirmed:true,cols:100,rows:28},options);
const attach = sessionId => call('attach',{sessionId});
const input = (sessionId,sequence,data) => call('write',{sessionId,sequence,dataBase64:Buffer.from(data).toString('base64')});
const until = async (fn,label,ms=16000) => {
  const until = Date.now()+ms;
  do {const value=await fn(); if (value) return value; await delay(60);} while (Date.now()<until);
  throw Error('Timed out waiting for '+label);
};
async function output(sessionId) {
  const pages = [];
  let offset = 0;
  for (;;) {
    const page = await call('read',{sessionId,offset,limit:16381});
    const bytes = Buffer.from(page.dataBase64,'base64');
    assert.equal(page.sessionId,sessionId);
    assert.equal(page.offset,offset);
    assert.equal(page.nextOffset,offset+bytes.length);
    assert(bytes.length<=16381);
    pages.push(bytes); offset=page.nextOffset;
    if (offset>=page.totalBytes) return Buffer.concat(pages);
  }
}
const marker = (id,word) => until(async()=> (await output(id)).toString().includes(word),word);
const ended = (id,ms) => until(async()=>{const v=await attach(id);return !v.running && v;},'exit '+id,ms);
function alive(pid) { try { process.kill(pid,0);return true; } catch(e) {if(e.code==='ESRCH') return false;throw e;} }

try {
  const list = await call('list');
  assert.equal(list.backend, windows ? 'ConPTY' : 'PTY');
  assert.equal(list.sessions.length,0);
  assert(list.profiles.length > 0);
  await assert.rejects(call('open',{command:'echo denied'}),/TERMINAL_CONFIRM_REQUIRED/);
  const operationId = randomUUID();
  const script = windows
    ? "Write-Host READY_ONE; $a=[Console]::ReadLine(); Write-Host READY_TWO; $b=[Console]::ReadLine(); Write-Host ('JOIN-'+$a+'-'+$b); Write-Host ('WIDTH-'+[Console]::WindowWidth); exit 7"
    : 'echo READY_ONE; read -r a; echo READY_TWO; read -r b; echo JOIN-$a-$b; echo WIDTH-$(stty size | awk \'{print $2}\'); exit 7';
  const {sessionId:id} = await open(script,{operationId});
  await assert.rejects(open(script,{operationId}),/ALREADY_DISPATCHED/);
  await assert.rejects(call('read',{sessionId:id},{threadId:'another-thread'}),/SESSION_NOT_FOUND/);
  await assert.rejects(call('forget',{sessionId:id,confirmed:true}),/STILL_RUNNING/);
  await marker(id,'READY_ONE');
  const size = await call('resize',{sessionId:id,cols:123,rows:32});
  assert.equal(size.cols,123);
  await input(id,1,'远舟\r');
  await marker(id,'READY_TWO');
  await assert.rejects(input(id,1,'duplicate\r'),/INPUT_SEQUENCE/);
  assert.equal((await attach(id)).lastWrittenSequence,1);
  await input(id,2,'中文\r');
  assert.equal((await ended(id)).exitCode,7);
  const bytes = await output(id);
  assert(bytes.toString().includes('JOIN-远舟-中文'));
  assert(bytes.toString().includes('WIDTH-123'));
  assert(!bytes.toString().startsWith('\x1b[6n'));
  console.log('PASS identity, no duplicate launch/input, interactive Chinese, native resize and exit 7');
  if(windows) {
    const reserved = await open('exit 259');
    assert.equal((await ended(reserved.sessionId)).exitCode,259,'STILL_ACTIVE is also a valid Windows exit code');
    const cmd = await call('open',{command:'echo CMD_PROFILE & exit /b 12',shell:'cmd',confirmed:true});
    assert.equal((await ended(cmd.sessionId)).exitCode,12);
    assert((await output(cmd.sessionId)).toString().includes('CMD_PROFILE'));
  }

  const many = await open(windows
    ? "[Console]::WriteLine('BEGIN-LOG'); 1..4096 | ForEach-Object { [Console]::WriteLine(('中文-' + $_ + '-' + ('x'*55))) }; [Console]::WriteLine('END-LOG')"
    : "echo BEGIN-LOG; i=0; while [ $i -lt 4096 ]; do printf '中文-%s-%055d\\n' $i 0; i=$((i+1)); done; echo END-LOG");
  const result = await ended(many.sessionId,30000);
  assert.equal(result.outputError,false);
  assert.equal(result.exitCode,0);
  const all = await output(many.sessionId);
  assert.equal(all.length,result.totalBytes);
  assert(all.length>65536,'Expected several PTY log pages');
  assert(all.toString().includes('END-LOG'));
  const exportParams = {sessionId:many.sessionId,path:'terminal-export.raw'};
  await assert.rejects(call('export',exportParams),/CONFIRM_REQUIRED/);
  const saved = await call('export',{...exportParams,confirmed:true});
  assert.equal(saved.bytes,all.length);
  assert.deepEqual(await readFile(join(agent.root,exportParams.path)),all);
  await assert.rejects(call('export',{...exportParams,confirmed:true}),/DESTINATION_EXISTS/);
  console.log('PASS raw log paged and exported byte-for-byte',all.length);

  const interrupt = await open(windows ? 'Write-Host BEFORE_BREAK; Start-Sleep -Seconds 60; Write-Host NEVER_AFTER_BREAK'
    : 'echo BEFORE_BREAK; sleep 60; echo NEVER_AFTER_BREAK');
  await marker(interrupt.sessionId,'BEFORE_BREAK');
  await call('interrupt',{sessionId:interrupt.sessionId,sequence:1});
  const broken = await ended(interrupt.sessionId);
  assert.equal(broken.treeClosed,true);
  assert(!(await output(interrupt.sessionId)).toString().includes('NEVER_AFTER_BREAK'));
  console.log('PASS Ctrl+C stopped foreground command');

  const tree = await open(windows
    ? "$child=Start-Process -FilePath powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile -Command Start-Sleep -Seconds 60' -PassThru; Set-Content -LiteralPath child.pid -Value $child.Id -Encoding ascii; Write-Host CHILD_READY; Start-Sleep -Seconds 60"
    : 'sleep 60 & echo $! > child.pid; echo CHILD_READY; wait');
  await marker(tree.sessionId,'CHILD_READY');
  const pid = Number(await readFile(join(agent.root,'child.pid'),'utf8'));
  assert(Number.isSafeInteger(pid) && pid > 1 && alive(pid));
  const stopped = await call('terminate',{sessionId:tree.sessionId,confirmed:true});
  assert.equal(stopped.treeClosed,true);
  await until(()=>!alive(pid),'owned descendant exit');
  console.log('PASS explicit termination reaped child tree');

  const previous = await open(windows ? 'Write-Host OWNED_SESSION; Start-Sleep -Seconds 60' : 'echo OWNED_SESSION; sleep 60');
  await marker(previous.sessionId,'OWNED_SESSION');
  await agent.disconnect();
  const after = await attach(previous.sessionId);
  assert.equal(after.status,'terminated');
  assert.equal(after.treeClosed,true);
  assert(!alive(previous.processId));
  assert((await output(previous.sessionId)).toString().includes('OWNED_SESSION'));
  await assert.rejects(input(previous.sessionId,1,'not replayed\r'),/TERMINAL_ENDED/);
  await call('forget',{sessionId:previous.sessionId,confirmed:true});
  await assert.rejects(attach(previous.sessionId),/SESSION_NOT_FOUND/);
  console.log(JSON.stringify({ok:true,backend:list.backend,rawLogBytes:all.length,output:agent.output}));
} finally {
  await agent.close();
}
