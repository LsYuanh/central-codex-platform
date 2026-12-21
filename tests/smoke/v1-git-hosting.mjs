// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// D08 / T15. Real Agent and Git, offline hosting adapter and local-only transport.
// Pass --deadline to exercise the built-in 120-second Agent command deadline too.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {copyFile,mkdir,readFile,writeFile} from 'node:fs/promises';
import {delimiter,dirname,isAbsolute,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {startV1Agent} from '../support/v1-agent.mjs';
import {fixture,operations} from './v1-git-fixture.mjs';

const windows = process.platform === 'win32';
const name = windows ? 'git.exe' : 'git';
const gitBin = process.env.PATH.split(delimiter).filter(p=>isAbsolute(p)).map(p=>join(p,name)).find(existsSync);
assert(gitBin, 'Local Git is required');
// Do not propagate a developer's repository, provider or login settings.
for (const key of Object.keys(process.env)) if (/^(?:GIT_|GH_|GITHUB_|SSH_)/i.test(key)) delete process.env[key];
const {root,repo,home,env,git,bare} = await fixture();
const toolBin = join(root,'test-bin');
const helper = fileURLToPath(new URL('../support/v1-git-hosting-cli.mjs', import.meta.url));
const shQuote = value => "'" + value.replaceAll('\\','/').replaceAll("'","'\\''") + "'";
await mkdir(toolBin);
const shim = join(toolBin,windows ? 'gh.cmd' : 'gh');
await writeFile(shim,windows ?
  '@echo off\r\n"' + process.execPath + '" "' + helper + '" gh %*\r\n' :
  '#!/bin/sh\nexec ' + shQuote(process.execPath) + ' ' + shQuote(helper) + ' gh "$@"\n',
  {mode:0o755,flag:'wx'});
Object.assign(env,{
  PATH:[toolBin,dirname(gitBin),...(windows ? [join(process.env.SystemRoot,'System32')] : [])].join(delimiter),
  GH_CONFIG_DIR:home, V1_HOSTING_ROOT:root, V1_HOSTING_GIT:gitBin,
});
const cliNames = windows ? ['gh.exe','gh.cmd','gh.bat'] : ['gh'];
const resolved = env.PATH.split(delimiter).flatMap(folder=>cliNames.map(file=>join(folder,file))).find(existsSync);
assert.equal(resolved,shim);
const agentName = windows ? 'local-agent.exe' : 'local-agent';
const binary = join(toolBin,agentName);
await copyFile(resolve(process.env.AGENT_SMOKE_BINARY??join('target','debug',agentName)),binary);
process.env.AGENT_SMOKE_BINARY = binary;
const project = 'code.example.invalid/team/repo';
const hosted = 'ssh://git@code.example.invalid/team/repo.git';
const branch = 'topic';
git(repo,'switch','-c',branch);
git(repo,'push','origin','main',branch);
const head = git(repo,'rev-parse','HEAD');
const stateFile = join(root,'hosting.json');
const state = async()=>JSON.parse(await readFile(stateFile,'utf8'));
const set = patch=>writeFile(stateFile,JSON.stringify({head,status:'OPEN',mode:'ok',...patch}));
const events = async()=> (await readFile(join(root,'events.jsonl'),'utf8')).trim().split('\n').filter(Boolean).map(s=>JSON.parse(s));
const count = async match => (await events()).filter(match).length;
await set({});
// No SSH binary is invoked. The test transport validates its two allowed
// service names and runs only Git against the disposable bare repository.
git(repo,'config','protocol.allow','never');
git(repo,'config','protocol.ssh.allow','always');
git(repo,'config','ssh.variant','ssh');
git(repo,'config','core.sshCommand',shQuote(process.execPath)+' '+shQuote(helper)+' transport');
git(repo,'remote','set-url','origin',hosted);
assert(git(repo,'ls-remote','--heads','origin','refs/heads/topic').startsWith(head));
assert.equal(await count(e=>e.service==='upload-pack'),1);

const agent = await startV1Agent({workspaceRoot:repo,env});
const {inspect,call} = operations(agent,repo);
const status = async operationId => (await agent.call('receipt','status',{operationId})).status;
const check = msg => console.log('PASS ' + msg);
try {
  const initial = await inspect();
  assert(initial.gh && initial.git && initial.clean);
  const [origin] = initial.remotes;
  assert.equal(origin.project,project);
  assert.equal(origin.fetch,'ssh://'+project+'.git');
  assert.deepEqual(origin.push,[origin.fetch]);
  const defaults = {remote:origin.name,remoteVersion:origin.remoteVersion,version:initial.version,branch,confirmed:true};
  const action = (name,params={},options={})=>call(name,{...defaults,...params},options);
  const create = {baseBranch:'main',title:'Fixture draft',body:'本地验证\nSecond line\n'};
  const pr = {number:12,headCommit:head};
  const comment = {...pr,body:'独立的评论\nAnother line.'};
  const merge = {...pr,method:'squash'};
  const write = async (name,params,expected,options={})=>{
    const operationId = randomUUID();
    const before = await count(e=>e.accepted||e.dropped);
    const pending = action(name,params,{operationId,...options});
    const answer = expected === 'succeeded' ? await pending : await assert.rejects(pending,expected);
    const receipt = (await inspect()).receipts[0];
    assert.equal(receipt.action,name);
    assert.equal(await status(operationId),receipt.state);
    if (answer) {
      assert.equal(receipt.state,'succeeded');
      assert.deepEqual(answer.receipt,receipt);
    }
    if (params.body) assert(!JSON.stringify(receipt).includes(params.body.split('\n')[0]));
    const after = await count(e=>e.accepted||e.dropped);
    assert(after - before <= 1, 'A remote operation was automatically repeated');
    const requestCount = (await events()).length;
    await assert.rejects(action(name,params,{operationId}),/OPERATION_ALREADY_DISPATCHED/);
    assert.equal((await events()).length,requestCount);
    return {receipt,answer,accepted:after-before,operationId};
  };

  for (const operation of ['pr.list','pr.view','ci','pr.create','pr.comment','pr.merge']) {
    await assert.rejects(action(operation,{confirmed:false}),/GIT_CONFIRMATION_REQUIRED/);
    await assert.rejects(action(operation,{remoteVersion:'old'}),/GIT_REMOTE_CHANGED/);
  }
  assert.equal(await count(e=>e.op),0);
  for (const op of ['pr.list','ci']) {
    const first = await action(op);
    assert.equal(first.project,project);
    assert.equal(first.rows.length,50);
    assert.equal(first.nextOffset,50);
    const second = await action(op,{offset:first.nextOffset});
    assert.equal(second.rows.length,5);
    assert.equal(second.nextOffset,null);
    const key = op==='pr.list' ? 'number' : 'databaseId';
    assert.equal(new Set([...first.rows,...second.rows].map(row=>row[key])).size,55);
    if (op==='ci') assert.equal(first.rows[0].conclusion,'failure');
  }
  assert.equal((await action('pr.view',pr)).headRefOid,head);
  await set({mode:'auth'});
  await assert.rejects(action('pr.list'),/GH_AUTH_REQUIRED/);
  await set({mode:'bad-query'});
  await assert.rejects(action('ci'),/GH_QUERY_FAILED/);
  check('confirmed, redacted remote target, paged PR and CI results, authorization and malformed response');

  await set({});
  const created = await write('pr.create',create,'succeeded');
  assert.equal(created.receipt.target,project+' topic → main');
  assert.equal(created.receipt.url,'https://'+project+'/pull/22');
  for(const mode of ['moved-head','changed-base','published']) {
    await set({mode});
    const mismatch=await write('pr.create',create,/GIT_REMOTE_RESULT_UNKNOWN/);
    assert.equal(mismatch.accepted,1);
    assert.equal(mismatch.receipt.state,'unknown');
  }
  check('created PR readback verifies the expected commit, base and draft flag without replay');
  await set({});
  const posted = await write('pr.comment',comment,'succeeded');
  assert.equal(posted.receipt.target,project+' #12');
  assert.equal(posted.receipt.number,12);
  assert.equal((await events()).find(e=>e.op==='pr create').body,create.body);
  assert.equal((await events()).find(e=>e.op==='pr comment').body,comment.body);
  assert(!(await events()).some(e=>e.args?.some(arg=>arg.includes('Second line')||arg.includes('Another line'))));
  const stale = await write('pr.merge',{...merge,headCommit:'0'.repeat(40)},/GH_PR_CHANGED/);
  assert.equal(stale.receipt.state,'failed');
  assert.equal(stale.accepted,0);
  const merged = await write('pr.merge',merge,'succeeded');
  assert.equal(merged.receipt.target,project+' #12');
  assert.equal((await action('pr.view',pr)).state,'MERGED');
  check('PR create, Unicode stdin, comment and merge use matching targets and guarded commit');

  await set({mode:'lost'});
  const lost = await write('pr.comment',comment,/GIT_REMOTE_RESULT_UNKNOWN/);
  assert.equal(lost.receipt.state,'unknown');
  assert.equal(lost.accepted,1);
  await agent.disconnect();
  assert.equal(await status(lost.operationId),'unknown');
  await assert.rejects(action('pr.comment',comment,{operationId:lost.operationId}),/OPERATION_ALREADY_DISPATCHED/);
  assert.equal((await state()).comments,1);
  check('lost write reply kept unknown, duplicate operation ID blocked even after reconnection');

  await set({mode:'lost-push'});
  git(repo,'commit','--allow-empty','-m','offline upload');
  const upload = await inspect();
  const pushed = await write('push',{version:upload.version},/GIT_REMOTE_RESULT_UNKNOWN/);
  assert.equal(pushed.receipt.state,'unknown');
  assert.equal(pushed.accepted,1);
  assert.equal(git(bare,'rev-parse','refs/heads/topic'),upload.head);
  assert.equal(await count(e=>e.service==='receive-pack'),1);
  const reconciled = await action('fetch',{version:(await inspect()).version});
  assert.equal(reconciled.head,upload.head);
  assert.equal((await inspect()).receipts.find(row=>row.id===pushed.receipt.id).state,'unknown');
  assert.equal(await count(e=>e.service==='receive-pack'),1);
  defaults.version = (await inspect()).version;
  check('real local Git accepted the commit before its acknowledgement was dropped');

  await set({mode:'empty'});
  const empty = await write('pr.create',create,/GIT_REMOTE_RESULT_UNKNOWN/);
  assert.equal(empty.receipt.state,'unknown');
  assert.equal(empty.accepted,1);
  await set({mode:'wrong-result'});
  const wrong = await write('pr.comment',comment,/GIT_REMOTE_RESULT_UNKNOWN/);
  assert.equal(wrong.receipt.state,'unknown');
  assert(!JSON.stringify(wrong.receipt).includes('other.example.invalid'));
  await set({mode:'queued'});
  const queued = await write('pr.merge',merge,/GIT_REMOTE_RESULT_UNKNOWN/);
  assert.equal(queued.receipt.state,'unknown');
  assert.equal((await state()).status,'OPEN');
  await set({mode:'wrong-pr'});
  const wrongPr = await write('pr.comment',comment,/GH_QUERY_FAILED/);
  assert.equal(wrongPr.accepted,0);
  await set({mode:'wrong-project'});
  await assert.rejects(action('pr.view',pr),/GH_QUERY_FAILED/);
  await assert.rejects(action('pr.list'),/GH_QUERY_FAILED/);
  await assert.rejects(action('ci'),/GH_QUERY_FAILED/);
  await set({mode:'change-target'});
  const replaced = await write('pr.comment',comment,/GIT_REMOTE_CHANGED/);
  assert.equal(replaced.accepted,0);
  git(repo,'remote','set-url','origin',hosted);
  await set({mode:'draft'});
  const draft = await write('pr.merge',merge,/GH_PR_CHANGED/);
  assert.equal(draft.accepted,0);
  await set({mode:'redact'});
  assert.equal((await action('pr.view',pr)).url,'https://'+project+'/pull/12');
  for (const op of ['pr.list','ci']) assert(!JSON.stringify(await action(op)).includes('private-marker'));
  assert.equal(created.receipt.number,22);
  assert.equal(merged.receipt.head,head);
  check('empty, misdirected or queued replies cannot produce a verified success');

  await set({mode:'hang'});
  const controller = new AbortController();
  const interrupted = write('pr.comment',comment,/CANCELLED|GIT_REMOTE_RESULT_UNKNOWN/,{signal:controller.signal});
  for (let i=0; i<90 && !(await state()).comments; i++) await delay(50);
  controller.abort();
  const aborted = await interrupted;
  assert.equal(aborted.receipt.state,'unknown');
  assert.equal(aborted.accepted,1);
  check('cancellation during a pending write leaves a reconciliation receipt');
  if (process.argv.includes('--deadline')) {
    await set({mode:'hang'});
    const start = Date.now();
    const timed = await write('pr.comment',comment,/TIMEOUT|GIT_REMOTE_RESULT_UNKNOWN/,{timeoutMs:135000});
    assert.equal(timed.receipt.state,'unknown');
    assert.equal(timed.accepted,1);
    assert(Date.now() - start >= 110000);
    check('real Agent deadline preserves the unknown result without replay');
  }
  console.log(JSON.stringify({ok:true,offline:true,deadline:process.argv.includes('--deadline')}));
} finally {
  await agent.close();
}
