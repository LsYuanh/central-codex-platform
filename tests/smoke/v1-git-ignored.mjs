// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// A clean Git status may still hide client-owned ignored files.
import assert from 'node:assert/strict';
import {copyFile,readFile,writeFile,utimes} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {startV1Agent} from '../support/v1-agent.mjs';
import {fixture,operations} from './v1-git-fixture.mjs';

const {root,repo,env,git,bare} = await fixture();
const exe = process.platform==='win32'?'local-agent.exe':'local-agent';
const binary = join(root,exe);
await copyFile(process.env.AGENT_SMOKE_BINARY??resolve('target','debug',exe),binary);
process.env.AGENT_SMOKE_BINARY = binary;
const agent = await startV1Agent({workspaceRoot:repo,env});
const {call,apply,inspect} = operations(agent,repo);
const tree = async name => (await call('worktrees')).rows.find(t=>t.branch===name);
const remove = row => apply('worktree.remove',{tree:row.path,sourceVersion:row.version,
  deleteIgnored:true,ignoredVersion:row.ignoredVersion});
const file = 'local.tmp', origin = join(repo,file);
const checks = [];
async function test(name, body) {
  try { await body(); console.log('PASS '+name); }
  catch(error) { checks.push(name + ' ' + error.message); }
}
try {
  const first = await apply('worktree.create',{newPath:join(root,'discard'),branch:'discard'});
  const ignored = join(first.path,file);
  const tick = new Date(1700000000000);
  await writeFile(ignored,'original'); await utimes(ignored,tick,tick);
  const old = await tree(first.branch);
  assert.equal(old.ignored,1);
  await writeFile(ignored,'modified'); await utimes(ignored,tick,tick);
  await test('same pathname, size and timestamp cannot authorize deletion of changed ignored content',async()=>{
    await assert.rejects(remove(old),/GIT_WORKTREE_IGNORED/);
    assert.equal(await readFile(ignored,'utf8'),'modified');
    const current = await tree(first.branch);
    assert.notEqual(current.ignoredVersion,old.ignoredVersion);
    assert((await remove(current)).removed);
  });

  const source = await apply('worktree.create',{newPath:join(root,'feature'),branch:'feature'});
  await writeFile(join(source.path,file),'incoming tracked content');
  git(source.path,'add','--force',file);
  git(source.path,'commit','-m','track a formerly ignored file');
  const head = git(repo,'rev-parse','HEAD');
  await writeFile(origin,'local changes');
  assert((await inspect()).clean);
  const draft = await call('handoff.preview',{tree:source.path});
  await test('fast-forward handoff protects ignored local files',async()=>{
    await assert.rejects(apply('handoff.apply',{...draft,mode:'commits'}),/GIT_APPLY_CONFLICT|GIT_HANDOFF_CONFLICT/);
    assert.equal(await readFile(origin,'utf8'),'local changes');
    assert.equal(git(repo,'rev-parse','HEAD'),head);
  });

  const pullTarget = join(root,'pull');
  git(repo,'worktree','add','--detach',pullTarget,head);
  await writeFile(join(pullTarget,file),'local changes');
  git(source.path,'push','origin','HEAD:refs/heads/main');
  assert.equal(git(bare,'rev-parse','main'),git(source.path,'rev-parse','HEAD'));
  const remoteVersion = (await inspect({path:pullTarget})).remotes[0].remoteVersion;
  await test('fast-forward pull protects ignored local files',async()=>{
    await assert.rejects(apply('pull',{path:pullTarget,remote:'origin',remoteVersion,branch:'main'}),/GIT_APPLY_CONFLICT/);
    assert.equal(await readFile(join(pullTarget,file),'utf8'),'local changes');
    assert.equal(git(pullTarget,'rev-parse','HEAD'),head);
  });
  assert.deepEqual(checks,[]);
} finally {
  await agent.close();
}
