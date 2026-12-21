// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {test} from "node:test";
import assert from "node:assert/strict";
import {FairAdmission} from "../../services/central-gateway/dist/fair-admission.js";
import {WorkerManager} from "../../services/central-gateway/dist/worker-manager.js";
import {setTimeout as pause} from "node:timers/promises";

test("blocked users do not reserve turns; interactive first; background work ages",()=>{
  let now=10,online=false;
  const q=new FairAdmission(()=>now,100);
  const blocked=q.enter("one","interactive",()=>online);
  const slow=q.enter("two","background",()=>true);
  const high=q.enter("two","interactive",()=>true);
  assert(!slow.take());assert(high.take());
  const next=q.enter("two","interactive",()=>true);
  online=true;assert(!next.take());assert(blocked.take());
  now=111;
  assert.equal(q.oldestWaitMs,101);
  assert(!next.take());assert(slow.take());assert(next.take());
  assert.equal(q.size,0);assert(!slow.take());
});

function sample(t,{maxWorkers=3,maxRequests=1,perUserTurns=1,totalTurns=1}={}){
  const events=[], bridges=new Map();
  const manager=new WorkerManager({
    root:".",nativeManagedPaths:true,perUser:true,maxWorkers,maxRequests,perUserTurns,totalTurns,
    idleMs:60000,cooldownMs:0,event(){},
    create(owner){
      const bridge={alive:true,enforcedRuntimeReady:true,respond(){},close(){this.alive=false;},
        async request(method,p){
          events.push({method,owner,id:p.threadId});
          if(p.block)return await p.block;
          return {turn:{id:p.threadId,status:"inProgress"}};
        }};
      bridges.set(owner,bridge);return bridge;
    }
  });
  t.after(()=>manager.close());
  const start=(name,id,purpose,guard)=>manager.forUser(name,purpose).request("turn/start",{threadId:id},guard);
  const finish=({id,owner})=>manager.notification(owner,bridges.get(owner),{method:"turn/completed",params:{threadId:id,turn:{id,status:"completed"}}});
  return {manager,start,events,finish,bridges};
}
test("T20: 90 queued calls share a single turn; stable owners rotate before an owner's next turn",{timeout:18000},async t=>{
  const {manager,start,events,finish}=sample(t);
  const arrivals=new Map();
  const pending=[];
  for(const who of ["a","b","c"]){
    for(let i=0;i<30;i++){
      const id=who+i;
      arrivals.set(id,performance.now());
      pending.push(start(who,id));
    }
  }
  const waits=[];
  for(let n=0;n<90;n++){
    for(let i=0;i<100&&events.length===n;i++)await pause(2);
    assert.equal(events.length,n+1);
    const ev=events[n];
    waits.push(performance.now()-arrivals.get(ev.id));
    assert.equal(ev.owner,["a","b","c"][n%3]);
    assert.equal(manager.snapshot().reduce((count,w)=>count+w.activeTurns,0),1);
    assert.equal(manager.workload().queuedRequests,89-n);
    assert(!manager.quiesceIfIdle());
    finish(ev);
  }
  await Promise.all(pending);
  assert.equal(new Set(events.map(e=>e.id)).size,90);
  assert.deepEqual(manager.workload(),{queuedRequests:0,oldestWaitMs:0,unconfirmedTurns:0});
  assert(manager.quiesceIfIdle());
  waits.sort((a,b)=>a-b);
  t.diagnostic(JSON.stringify({fixture:"loopback manager",samples:90,p50:waits[44],p95:waits[85],max:waits.at(-1)}));
});
test("T20: control requests bypass a stalled RPC; cancelled turns never reach the worker",async t=>{
  const {manager,start,events}=sample(t);
  const rpc=manager.forUser("a"),stall=Promise.withResolvers();
  const slow=rpc.request("thread/list",{block:stall.promise});
  let stopped=false;
  const wait=start("a","never","interactive",()=>{if(stopped)throw Error("CANCELLED");});
  stopped=true;
  await rpc.request("turn/interrupt",{threadId:"control"});
  await assert.rejects(wait,/CANCELLED/);
  assert.deepEqual(events.map(e=>e.method),["thread/list","turn/interrupt"]);
  stall.resolve({});await slow;assert(manager.quiesceIfIdle());
});
test("T20: waiting for a process prevents update; an unconfirmed exit does not free the slot",async t=>{
  const {manager,bridges}=sample(t,{maxWorkers:1});
  await manager.forUser("a").request("thread/list",{});
  const b=manager.forUser("b").request("thread/list",{});
  assert.equal(manager.workload().queuedRequests,1);assert(!manager.quiesceIfIdle());
  assert.equal(bridges.size,1);
  manager.exited("a",bridges.get("a"));
  await b;
  assert.equal(bridges.size,2);assert(manager.quiesceIfIdle());
});
test("unacknowledged dispatch stays visible until the matching history is proven",async t=>{
  const {manager,bridges}=sample(t);
  const rpc=manager.forUser("a");
  await rpc.request("thread/list",{});
  const bridge=bridges.get("a");
  bridge.request=async()=>{throw Error("RPC_TIMEOUT");};
  let token;
  await assert.rejects(rpc.request("turn/start",{threadId:"x"},undefined,stamp=>{token=stamp;}),/TIMEOUT/);
  assert.equal(manager.workload().unconfirmedTurns,1);
  assert(!manager.quiesceIfIdle());
  assert(manager.reconcileTurn("a","x",token,"turn","completed"));
  assert.equal(manager.workload().unconfirmedTurns,0);
});
