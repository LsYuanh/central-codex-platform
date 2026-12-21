// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {restore} from '../../scripts/maintenance/restore-worker-snapshot.mjs';

mkdirSync('target', {recursive:true});
const key = name => createHash('sha256').update(name).digest('hex');
const index = path => join(path, 'home', 'state_5.sqlite');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
function fixture() {
  const root = mkdtempSync(join(realpathSync('target'), 'relocate-'));
  const original = join(root,'old'), snapshot = join(root, 'cold copy'), output = join(root, '恢复');
  const state = {version:1,workerLayout:'per-user/v1',users:{},unknown:original};
  const rows = [];
  for (const owner of ['one','two']) {
    const base = join('workers',key(owner)), dir = join(snapshot,base), from = join(original,base);
    const id = randomUUID(), archived = owner === 'two';
    const folder = join('home',archived?'archived_sessions':'sessions','2026');
    const log = join(folder,'same.jsonl'), old = join(from,log);
    mkdirSync(join(dir,folder),{recursive:true});
    mkdirSync(join(dir,'runtime'));
    writeFileSync(join(dir,log),JSON.stringify({type:'session_meta',payload:{id,cwd:join(from,'runtime')}})+'\n'+
      JSON.stringify({type:'message',text:old})+'\n');
    const db = new DatabaseSync(index(dir));
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT)');
    db.prepare('INSERT INTO threads VALUES(?,?,?,?)').run(id,old,join(from,'runtime'),old);
    db.close();
    const summary = {id,path:archived?join(from,'home','sessions','same.jsonl'):old,clientProject:{path:old},isArchived:archived};
    state.users[owner] = [{id,summary},{id:randomUUID(),summary:{path:null}}];
    rows.push({owner,id,dir,base,log,old,summary});
  }
  const save = () => writeFileSync(join(snapshot,'gateway-state.json'),JSON.stringify(state));
  save();
  return {snapshot,original,output,save,rows,state};
}

test('relocates only verified per-user paths, including archives, leaving source and log bytes intact',()=>{
  const fixtureData = fixture();
  const {snapshot,output,rows,original} = fixtureData;
  const before = readFileSync(join(snapshot,'gateway-state.json'));
  assert.deepEqual(restore(fixtureData),{workers:2,rollouts:2,summaries:2});
  const data = join(output,'data'), state = json(join(data,'gateway-state.json'));
  assert.equal(state.unknown,original);
  assert.deepEqual(readFileSync(join(snapshot,'gateway-state.json')),before);
  for (const {owner,id,dir,base,log,old} of rows) {
    const to = join(data,base);
    const [entry,empty] = state.users[owner];
    assert.equal(empty.summary.path,null);
    assert.equal(entry.summary.path,join(to,log));
    assert.equal(entry.summary.clientProject.path,old);
    assert.deepEqual(readFileSync(join(dir,log)),readFileSync(join(to,log)));
    for (const root of [dir,to]) {
      const db = new DatabaseSync(index(root),{readOnly:true});
      const row = db.prepare('SELECT * FROM threads WHERE id=?').get(id);
      assert.equal(row.title,old);
      assert.equal(row.rollout_path,root===dir?old:join(to,log));
      assert.equal(row.cwd,join(root===dir?join(original,base):to,'runtime'));
      db.close();
    }
  }
  assert.throws(()=>restore(fixtureData),{code:'EEXIST'});
  assert.throws(()=>restore({...fixtureData,output:join(snapshot,'inside')}),/NESTED_OUTPUT/);
});

for(const [name,change,expected] of [
  ['different user root',f=>{f.rows[1].summary.path=f.rows[0].old;},/WRONG_ROOT/],
  ['swapped owners',f=>{[f.state.users.one,f.state.users.two]=[f.state.users.two,f.state.users.one];},/OWNER_MISMATCH/],
  ['wrong original',f=>{f.original+='x';},/WRONG_ROOT/],
  ['wrong log identity',f=>{const {dir,log}=f.rows[1];writeFileSync(join(dir,log),'{"type":"session_meta","payload":{"id":"other"}}\n');},/ROLLOUT_ID/],
  ['unknown index version',f=>writeFileSync(join(f.rows[0].dir,'home','state_6.sqlite'),''),/UNSUPPORTED_INDEX/],
  ['shared inode',f=>linkSync(index(f.rows[0].dir),join(f.snapshot,'linked')), /UNSAFE_FILE/],
  ['incomplete copy',f=>{const db=new DatabaseSync(index(f.rows[0].dir));db.exec("UPDATE threads SET rollout_path=rollout_path||'.missing.jsonl'");db.close();},/MISSING_ROLLOUT/],
])test(name+' never publishes a partial restore',()=>{
  const f=fixture();
  change(f);f.save();
  assert.throws(()=>restore(f),expected);
  assert.equal(existsSync(join(f.output,'data')),false);
});
