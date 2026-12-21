// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { JsonGatewayStore } from "../../services/central-gateway/dist/gateway-state.js";
import { SqliteGatewayStore } from "../../services/central-gateway/dist/sqlite-store.js";
import { StateCatalog } from "../../services/central-gateway/dist/state-catalog.js";

mkdirSync("target",{recursive:true});
const dir = mkdtempSync(resolve("target/gateway-storage-"));
const state = {
  version:1,workerLayout:"per-user/v1",extra:{fixture:"private-text-not-for-report"},
  projects:[{id:"project",revision:4,userId:"one",deviceId:"desk",deviceKey:"install",
    name:"项目",folders:["C:\\sample","C:\\sample2"],future:1}],
  users:{
    one:[{id:"new",summary:{id:"new",outputs:[],isArchived:true},future:[true]},
      {id:"old",summary:{id:"old",deviceId:"desk",deviceKey:"install",archivedAt:"2025-09-19",
        permissionMode:"ask",future:null,clientProject:{id:"project",revision:3,name:"旧目录",folders:["C:\\old"]},
        remoteWorkspace:{userId:"one",deviceId:"desk",deviceKey:"install",workspaceRoot:"C:/sample",policy:"remote-workspace/v1"},
        attachmentSubmissions:[{clientMessageId:"alpha",status:"unknown",attachments:[]},
          {clientMessageId:"beta",status:"submitting",kind:"steer",expectedTurnId:"t1",future:{x:1}}],
        outputs:[{id:"o1",status:"saving",threadId:"old"},{id:"o2",status:"generating"}]}}],
    two:[{id:"legacy",summary:{preview:"legacy"}}],
    empty:[],["__proto__"]:[{id:"proto",summary:{}}],
  },
};
for (const kind of ["json","sqlite"]) test(kind+" retains unknown fields, ownership, interrupted work and project versions",()=>{
  const path=join(dir,kind);
  const open=create=>kind==="json"?new JsonGatewayStore(path):SqliteGatewayStore.open(path,create?"create":"reopen");
  const store=open(true);
  try {
    store.replace(state);
    assert.deepEqual(store.read(),state);
    assert.throws(()=>store.putThread("two",state.users.one[1]),/NOT_OWNED/);
    assert.throws(()=>store.putThread("constructor",state.users.one[1]),/NOT_OWNED/);
    assert.deepEqual(store.read(),state);
    const next=structuredClone(state);
    next.users.one[1].summary.preview="仅更新本行";
    store.putThread("one",next.users.one[1]);
    assert.deepEqual(store.read(),next);
  } finally {store.close();}
  const restored=open(false);
  try {
    const catalog=new StateCatalog(restored);
    assert.equal(catalog.threadOwnerById.get("proto"),"__proto__");
    const summary=catalog.threadSummaryById.get("old");
    assert.deepEqual(summary.attachmentSubmissions.map(m=>m.status),["unknown","unknown"]);
    assert.deepEqual(summary.outputs.map(o=>o.status),["failed","generationFailed"]);
    assert.equal(summary.clientProject.revision,3);
    assert.equal(catalog.projects.snapshot()[0].revision,4);
    catalog.forget("new");
    catalog.save(catalog.projects);
    const after=restored.read();
    assert.deepEqual(after.users.one.map(e=>e.id),["old"]);
    assert.deepEqual(after.extra,state.extra);
    assert.deepEqual(after.users.two,state.users.two);
    assert.equal(after.users.one[0].summary.attachmentSubmissions[1].future.x,1);
  } finally {restored.close();}
});
test("failed replacement and failed incremental writes roll back in full",()=>{
  const file=join(dir,"reject.sqlite");
  const store=SqliteGatewayStore.open(file,"create");
  try {
    assert.throws(()=>store.read(),/IMPORT_INCOMPLETE/);
    store.replace(state);
    for(const mutate of [
      s=>s.remoteWorkspace.userId="two", s=>s.remoteWorkspace.deviceKey="new-install",
      s=>s.outputs.push(s.outputs[0]),s=>s.outputs[1].threadId="foreign",
      s=>s.attachmentSubmissions.push(s.attachmentSubmissions[0]),
      s=>s.clientProject.revision=0, s=>s.id="other", s=>s.attachmentSubmissions={},
    ]) {
      const copy=structuredClone(state);
      mutate(copy.users.one[1].summary);
      assert.throws(()=>store.replace(copy));
      assert.throws(()=>store.putThread("one",copy.users.one[1]));
      assert.deepEqual(store.read(),state);
    }
    assert.equal(store.readThread("two","old"),undefined);
    store.check();
  } finally {store.close();}
  assert.throws(()=>SqliteGatewayStore.open(file,"create"));
  const db=new DatabaseSync(file);
  db.exec("PRAGMA user_version=5");
  db.close();
  assert.throws(()=>SqliteGatewayStore.open(file,"reopen"),/INCOMPATIBLE/);
});
test("uncommitted SQLite transaction does not survive process loss",()=>{
  const file=join(dir,"interrupted.sqlite"),store=SqliteGatewayStore.open(file,"create");
  store.replace(state);store.close();
  const child=spawnSync(process.execPath,["--input-type=module","-e",`
    import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE;DELETE FROM threads;');
    process.exit(43);`,file],{windowsHide:true,timeout:10000});
  assert.equal(child.status,43);
  const reopened=SqliteGatewayStore.open(file,"reopen");
  try {reopened.check();assert.deepEqual(reopened.read(),state);}finally{reopened.close();}
});
test("offline CLI backup and reverse export are equivalent, no live switch or private reporting",()=>{
  const source=join(dir,"source.json"),out=join(dir,"copies");
  const run=()=>spawnSync(process.execPath,["scripts/maintenance/gateway-state-rehearsal.mjs",source,out],
      {windowsHide:true,encoding:"utf8",timeout:20000});
  for(const raw of [JSON.stringify(state),JSON.stringify({version:1,users:{one:[]}})]) {
    writeFileSync(source,raw);
    const child=run();
    assert.equal(child.status,0,child.stderr+child.stdout);
    const response=JSON.parse(child.stdout);
    assert.equal(response.result.activated,false);
    assert.equal(response.result.readyForCutover,false);
    assert.doesNotMatch(child.stdout,/private-text|install|sample|submission-text/);
    assert.equal(readFileSync(source,"utf8"),raw);
  }
  const copies=readdirSync(out);
  assert.equal(copies.length,2);
  for (const copy of copies) {
    const exported=JSON.parse(readFileSync(join(out,copy,"export.json")));
    if (exported.extra) assert.deepEqual(exported,state);
  }
  for(const invalid of ['{"version":1,"users":{"a":[],"\\u0061":[]}}','{"version":1,"users":{},"v":9007199254740993}',"not-json"]) {
    writeFileSync(source,invalid);
    assert.equal(run().status,1);
    assert.equal(readFileSync(source,"utf8"),invalid);
  }
  assert.deepEqual(readdirSync(out),copies);
});

test('live JSON and rehearsal reject ambiguous state without exposing or rewriting its contents',()=>{
  const source=join(dir,'ambiguous.json');
  const store=new JsonGatewayStore(source);
  const encoded='{"version":1,"users":{"one":[{"id":"t","summary":{"name":"private-text","\\u006eame":"b"}}]}}';
  const badBytes=Buffer.concat([Buffer.from('{"version":1,"users":{},"extra":"'),Buffer.from([0xff]),Buffer.from('"}')]);
  for(const value of [encoded,'{"version":1,"users":{"a":[],"\\u0061":[]}}',
    '{"version":1,"users":{},"n":9007199254740993}','{"version":1,"users":{},"n":1e309}',
    '{"version":1,"users":{},"n":-0}','{"private-text":bad}',badBytes]){
    const bytes=Buffer.from(value);
    writeFileSync(source,bytes);
    assert.throws(()=>new StateCatalog(store),error=>{
      assert.match(error.message,/GATEWAY_STATE_(CORRUPT|UNREADABLE)/);
      assert.doesNotMatch(error.message,/private-text|ambiguous\.json/);
      return true;
    });
    assert.deepEqual(readFileSync(source),bytes);
  }
  const safe={version:1, users:{one:[],two:[]},extra:[{n:2.5},{n:2.5}],text:'"a":{}\\\n9007199254740993'+ 'x'.repeat(4*1024*1024)};
  store.replace(safe);
  assert.deepEqual(store.read(),safe);
});
