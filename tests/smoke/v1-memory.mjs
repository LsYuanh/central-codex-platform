// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import test from "node:test";
import assert from "node:assert/strict";
import {PersonalMemory} from "../../services/central-gateway/dist/personal-memory.js";
import {HookQueue,hookReport,subscribed} from "../../services/central-gateway/dist/lifecycle-hooks.js";

const first={userId:"a",deviceId:"d1"},second={userId:"b",deviceId:"d1"};
const project={threadId:"ta",deviceKey:"key",project:{id:"project",name:"Example"}};
function setup(){
  const state={extra:"keep"};
  const m=new PersonalMemory(state,()=>{});
  const act=(action,p={},owner=first,ctx=project)=>m.action(owner,ctx,{action,revision:m.action(owner,ctx,{action:"list"}).revision,...p});
  return {m,act,state};
}
test("opt in, manual writes, correct source and no implicit import",()=>{
  const {m,act}=setup();
  assert.equal(act("list").enabled,false);
  const saved=act("save",{text:"Write in Chinese.",scope:"personal"});
  assert.equal(saved.notes[0].source,project.threadId);
  assert.deepEqual(m.prepare(first,project).input,[]);
  act("settings",{enabled:true,temporaryByDefault:false});
  assert.match(m.prepare(first,project).input[0].text,/Chinese/);
  assert.throws(()=>act("save",{id:saved.notes[0].id,text:"other",scope:"project"}),/NOT_FOUND/);
  act("save",{id:saved.notes[0].id,text:"New preference",scope:"personal"});
  m.forget(first.userId,project.threadId);
  assert.equal(act("list").notes[0].source,undefined);
  assert.match(m.prepare(first,project).input[0].text,/New preference/);
});
test("project identity includes device installation; second account sees no entries",()=>{
  const {m,act,state}=setup();
  act("settings",{enabled:true,temporaryByDefault:false});
  act("save",{text:"all devices",scope:"personal"});
  const saved=act("save",{text:"private project",scope:"project"});
  for(const [owner,ctx] of [[{...first,deviceId:"d2"},project],[first,{...project,deviceKey:"new"}],[first,{...project,project:{...project.project,id:"another"}}]]){
    assert.equal(act("list",{},owner,ctx).notes.length,1);
    assert.doesNotMatch(JSON.stringify(m.prepare(owner,ctx).input),/private project/);
    assert.throws(()=>act("remove",{id:saved.notes[1].id},owner,ctx),/NOT_FOUND/);
  }
  assert.equal(act("list",{},second).notes.length,0);
  act("save",{text:"other",scope:"personal"},second);
  assert.doesNotMatch(JSON.stringify(m.prepare(first,project).input),/other/);
  const restored=new PersonalMemory(JSON.parse(JSON.stringify(state)),()=>{});
  assert.equal(restored.action(first,project,{action:"list"}).notes.length,2);
  assert.equal(state.extra,"keep");
});
test("clear or disable while queued invalidates context, duplicate revision rejected",()=>{
  const {m,act}=setup();
  act("settings",{enabled:true,temporaryByDefault:false});
  act("save",{text:"preference",scope:"personal"});
  const snapshot=m.prepare(first,project);
  assert.throws(()=>act("clear",{scope:"all"}),/CONFIRM/);
  act("clear",{scope:"personal",confirmed:true});
  assert.throws(snapshot.check,/MEMORY_CHANGED/);
  assert.throws(()=>act("save",{revision:2,text:"late",scope:"personal"}),/MEMORY_CHANGED/);
  assert.deepEqual(m.prepare(first,project).input,[]);
});
test("temporary conversation excludes memory; default and per-conversation choice survive restart",()=>{
  const {m,act,state}=setup();
  act("settings",{enabled:true,temporaryByDefault:false});
  act("save",{text:"private",scope:"personal"});
  act("temporary",{temporary:true});
  assert.deepEqual(m.prepare(first,project).input,[]);
  assert.throws(()=>act("save",{text:"unwanted",scope:"personal"}),/TEMPORARY/);
  assert.equal(m.prepare(first,{...project,threadId:"new"}).input.length,1);
  act("settings",{enabled:true,temporaryByDefault:true});
  act("temporary",{temporary:false});
  const again=new PersonalMemory(state,()=>{});
  assert.equal(again.prepare(first,project).input.length,1);
  assert.equal(again.prepare(first,{...project,threadId:"other"}).input.length,0);
});
test("failed persistence leaves old state and unknown fields intact",()=>{
  const state={unknown:1};
  const m=new PersonalMemory(state,()=>{throw Error("disk full");});
  assert.throws(()=>m.action(first,project,{action:"save",scope:"personal",revision:0,text:"do not commit"}),/disk full/);
  assert.equal(m.action(first,project,{action:"list"}).notes.length,0);
  assert.deepEqual(state,{unknown:1});
  assert.throws(()=>new PersonalMemory({personalMemory:[{}]},()=>{}),/CORRUPT/);
});
test("hook subscription metadata cannot be a forged decision; unknown fields discarded",()=>{
  assert.equal(subscribed({features:[{id:"hooks",version:1,operations:["on.Stop"]}]},"Stop"),true);
  const entry={event:"PreToolUse",plugin:"test",decision:"deny",injected:"secret"};
  assert.throws(()=>hookReport({accepted:true,reports:[entry]},entry.event),/INVALID/);
  const out=hookReport({accepted:false,reports:[entry]},entry.event);
  assert.equal(out.reason,"HOOK_DENIED");assert(!JSON.stringify(out).includes("secret"));
});
test("hook queue serializes one thread; repeated starts deduplicate until Worker changes",async()=>{
  const queue=new HookQueue(),events=[];
  const run=(id,event,generation="one")=>queue.enqueue("t",generation,event,async()=>{events.push(id);if(id===3)throw Error("veto");});
  await Promise.all([run(1,"SessionStart"),run(2,"SessionStart"),assert.rejects(run(3,"UserPromptSubmit")),run(4,"UserPromptSubmit"),run(5,"SessionStart","next")]);
  assert.deepEqual(events,[1,3,4,5]);
});
