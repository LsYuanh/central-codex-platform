// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startV1Agent } from '../support/v1-agent.mjs';
import { fixture, operations, baseline, edited, secret, actionConfig } from './v1-git-fixture.mjs';

const { root, repo, git, env } = await fixture();
const agent = await startV1Agent({workspaceRoot:repo,env});
const {apply,call,inspect} = operations(agent,repo);
const read = (path,file) => readFile(join(path,file),'utf8');
const write = (path,file,content) => writeFile(join(path,file),content);
const tree = async branch => (await call('worktrees')).rows.find(t => t.branch === branch);
const remove = async (row,options={}) => apply('worktree.remove',{tree:row.path,sourceVersion:row.version,...options});
try {
  const base = (await inspect()).head;
  const first = await apply('worktree.create',{base,branch:'isolated-first',newPath:join(root,'独立一')});
  const second = await apply('worktree.create',{base,branch:'isolated-second',newPath:join(root,'task-two')});
  assert.equal((await inspect({path:first.path})).kind,'worktree');
  await assert.rejects(apply('worktree.create',{base,newPath:first.path}),/WORKTREE_OCCUPIED/);
  const listed = await tree(first.branch);
  assert(listed.managed);
  await assert.rejects(apply('worktree.remove',{tree:first.path,sourceVersion:listed.version},{threadId:'another-task'}),/WORKTREE_NOT_OWNED/);
  await assert.rejects(apply('worktree.remove',{tree:repo,sourceVersion:listed.version}),/WORKTREE_NOT_OWNED/);

  // Preparation can be retried on an existing tree, with a fresh source revision.
  const actions = await call('actions',{path:first.path});
  const invoke = (id,runId=randomUUID(),version=actions.version) => call('action.run',{path:first.path,id,runId,sourceVersion:version,confirmed:true});
  const prepare = await invoke('prepare');
  assert.equal(prepare.exitCode,0);
  assert.match(prepare.stdout,/\[redacted\]/);
  assert(!JSON.stringify(prepare).includes(secret));
  assert.equal((await invoke('fail')).exitCode,9);
  assert.equal((await invoke('prepare')).state,'succeeded');
  await write(first.path,'.yuanzhou/actions.json',actionConfig()+'\n');
  await assert.rejects(invoke('prepare'),/ACTION_SOURCE_CHANGED/);
  await write(first.path,'.yuanzhou/actions.json',actionConfig());
  const runId = randomUUID();
  const pending = invoke('wait',runId).then(()=>{throw Error('Expected cancellation')},error=>error);
  const deadline = Date.now() + 5000;
  while (!await access(join(first.path,'started.tmp')).then(()=>true,()=>false)) {
    assert(Date.now()<deadline,'waiting for project command to start');
    await delay(30);
  }
  assert((await tree(first.branch)).busy);
  await assert.rejects(call('action.cancel',{runId},{threadId:'another-task'}),/ACTION_NOT_RUNNING/);
  await assert.rejects(remove(await tree(first.branch)),/WORKTREE_BUSY/);
  assert.equal((await call('action.cancel',{runId})).state,'cancelling');
  assert.match((await pending).message,/CANCELLED/);

  await Promise.all([write(first.path,'alpha.txt',edited),write(second.path,'gamma.txt','second task\n')]);
  assert.equal(await read(repo,'alpha.txt'),baseline);
  assert.equal(await read(second.path,'alpha.txt'),baseline);
  assert.equal(await read(first.path,'gamma.txt'),'untouched\n');
  await assert.rejects(remove(await tree(first.branch)),/WORKTREE_DIRTY/);
  const firstPreview = await call('handoff.preview',{tree:first.path});
  assert(firstPreview.canPatch);
  await write(repo,'alpha.txt','other local edits\n');
  await assert.rejects(call('handoff.apply',{...firstPreview,mode:'patch',confirmed:true}),/VERSION_CONFLICT/);
  const conflict = await call('handoff.preview',{tree:first.path});
  assert.equal(conflict.canPatch,false);
  await assert.rejects(apply('handoff.apply',{...conflict,mode:'patch'}),/HANDOFF_CONFLICT/);
  assert.equal(await read(repo,'alpha.txt'),'other local edits\n');
  await write(repo,'alpha.txt',baseline);
  const next = await call('handoff.preview',{tree:first.path});
  await apply('handoff.apply',{...next,mode:'patch'});
  assert.equal(await read(repo,'alpha.txt'),edited);
  assert.equal(await read(first.path,'alpha.txt'),edited);
  await apply('discard',{files:[{path:'alpha.txt'}]});
  await apply('discard',{path:first.path,files:[{path:'alpha.txt'}]});
  const ignored = await tree(first.branch);
  assert.equal(ignored.ignored,1);
  await assert.rejects(remove(ignored),/WORKTREE_IGNORED/);
  await remove(ignored,{deleteIgnored:true,ignoredVersion:ignored.ignoredVersion});
  assert.equal(await tree(first.branch),undefined);
  assert.equal(git(repo,'rev-parse','isolated-first'),base);

  const selected = {path:second.path,files:[{path:'gamma.txt'}]};
  await apply('stage',selected);
  const commit = await apply('commit',{...selected,message:'second tree handback'});
  await assert.rejects(remove(await tree(second.branch)),/WORKTREE_UNMERGED/);
  const preview = await call('handoff.preview',{tree:second.path});
  assert(preview.canFastForward);
  await apply('handoff.apply',{...preview,mode:'commits'});
  assert.equal(git(repo,'rev-parse','HEAD'),commit.head);
  await remove(await tree(second.branch));
  assert.equal(await read(repo,'gamma.txt'),'second task\n');

  // Preserve both index and working area on copy. The patch handed back must
  // not overwrite or duplicate the original local edits.
  await write(repo,'alpha.txt',edited);
  git(repo,'add','alpha.txt');
  await write(repo,'beta 名称.txt','not staged\n');
  await write(repo,'新文件.txt','before\n');
  const copy = await apply('worktree.create',{newPath:join(root,'carry'),branch:'carry',includeChanges:true});
  assert.equal(copy.carried,true,JSON.stringify(copy));
  assert.match(git(copy.path,'diff','--cached'),/chosen-first/);
  assert.match(git(copy.path,'diff'),/not staged/);
  assert.equal(await read(copy.path,'新文件.txt'),'before\n');
  await write(copy.path,'gamma.txt','third task changes\n');
  const handback = await call('handoff.preview',{tree:copy.path});
  assert(handback.canPatch,JSON.stringify(handback));
  assert(!handback.summary.includes('alpha.txt'));
  await apply('handoff.apply',{...handback,mode:'patch'});
  assert.equal(await read(repo,'gamma.txt'),'third task changes\n');
  assert.equal(await read(repo,'新文件.txt'),'before\n');
  assert.match(git(repo,'diff','--cached'),/chosen-first/);
  const repeated = await call('handoff.preview',{tree:copy.path});
  assert.equal(repeated.patchBytes,0);
  await write(copy.path,'gamma.txt','fourth task changes\n');
  const incremental = await call('handoff.preview',{tree:copy.path});
  assert(incremental.canPatch);
  await apply('handoff.apply',{...incremental,mode:'patch'});
  assert.equal(await read(repo,'gamma.txt'),'fourth task changes\n');
  console.log('V1_GIT_WORKTREE_OK: real linked worktrees, task ownership, source-versioned preparation/stop/retry, ignored data guard, patch conflicts, fast-forward, carried changes');
} finally {
  await agent.close();
}
