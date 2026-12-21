// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkerManager } from '../../services/central-gateway/dist/worker-manager.js';
import {
  matchedSubmissions,publicSubmission,recordDispatch,requestDigest,submissionMarker,SubmissionDeadline,
} from '../../services/central-gateway/dist/submission-recovery.js';

const uid = 'turn-recovery-user', tid = 'turn-recovery-thread';
const timeout = 'App Server response timeout (turn/start); result unknown, reconcile before retry';
const history = (...turns) => ({thread:{id:tid, turns}});

// The production manager receives real event shapes but no model or device is contacted.
function fixture(t, run) {
  const bridges = [];
  const manager = new WorkerManager({
    root:'.', nativeManagedPaths:true, perUser:true, maxWorkers:2, perUserTurns:1, totalTurns:2,
    maxRequests:8, idleMs:60_000, cooldownMs:0, event(){},
    create() {
      const bridge={
        alive:true, enforcedRuntimeReady:true, close(){this.alive=false;}, respond(){},
        async request(method,params){return run(method,params,bridge);},
      };
      bridges.push(bridge);
      return bridge;
    },
  });
  t.after(()=>manager.close());
  const rpc=manager.forUser(uid);
  const emit=(method,params,bridge=bridges.at(-1))=>manager.notification(uid,bridge,{method,params:{threadId:tid,...params}});
  return {
    manager, bridges, emit, rpc,
    start:(guard,hook)=>rpc.request('turn/start',{threadId:tid},guard,hook),
    read:()=>rpc.request('thread/read',{threadId:tid,includeTurns:true}),
    started:id=>emit('turn/started',{turn:{id,status:'inProgress'}}),
    finished:(id,status='completed')=>emit('turn/completed',{turn:{id,status}}),
    active:()=>manager.snapshot()[0]?.activeTurns,
  };
}

for(const order of ['normal','completion before response','timeout then completion']) {
  test('R1: '+order+' followed by a terminal history read',async t=>{
    const turn={id:'first',status:'completed'};
    const f=fixture(t,method=>{
      if(method==='thread/read')return history(turn);
      assert.equal(method,'turn/start');
      f.started(turn.id);
      if(order==='completion before response')f.finished(turn.id);
      if(order==='timeout then completion')throw Error(timeout);
      return {turn:{id:turn.id}};
    });
    if(order==='timeout then completion')await assert.rejects(f.start(),/timeout/);
    else await f.start();
    if(order!=='completion before response')f.finished(turn.id);
    await f.read();
    assert.equal(f.active(),0,'completed turn still occupies the only admission slot');
    assert.equal(f.manager.quiesceIfIdle(),true);
  });
}

function receipt({method='turn/start',prior,steerId,stamp={workerEpoch:'epoch',reservationId:'reserved'}}={}){
  const entry={clientMessageId:'stable-msg',kind:steerId?'steer':'start',expectedTurnId:steerId,content:'prompt',attachments:[],status:'preparing',internalSubmission:{requestDigest:'fixture'}};
  const content=[{type:'text',text:'prompt'},submissionMarker(entry.clientMessageId)];
  recordDispatch(entry,stamp,method,content,prior);
  entry.status='unknown';
  const turn={id:'turn-1',status:'completed',items:[{type:'userMessage',content}]};
  return {entry,turn,content};
}

test('R1: read must prove one exact native user input, not any echoed marker',()=>{
  const {entry,turn,content}=receipt();
  const match=(...turns)=>matchedSubmissions(tid,[entry],history(...turns));
  assert.equal(match(turn)[0].turnId,turn.id);
  assert.equal(match({...turn,items:[{type:'userMessage',content:[{type:'text',text:content.map(c=>c.text).join('\n')}]}]}).length,1);
  assert.equal(match({...turn,items:[{type:'agentMessage',content}]}).length,0);
  assert.equal(match({...turn,items:[{type:'dynamicToolCall',content}]}).length,0);
  assert.equal(match({...turn,items:[{type:'userMessage',content:[{type:'text',text:'quote'},...content]}]}).length,0);
  assert.equal(match({...turn,items:[{type:'userMessage',content:[{type:'text',text:'prompt'},{type:'text',text:'[platform-message:stable-msg]'}]}]}).length,0);
  assert.equal(match(receipt().turn).length,0,'a previous attempt has a different nonce');
  assert.equal(match(turn,{...turn,id:'other'}).length,0);
  assert.equal(match({...turn,items:[...turn.items,...turn.items]}).length,0);
  assert.equal(matchedSubmissions('another-thread',[entry],history(turn)).length,0);
  assert.equal(matchedSubmissions(tid,[publicSubmission(entry)],history(turn)).length,0);
  assert.equal(matchedSubmissions(tid,[{...entry,status:'failed'}],history(turn)).length,0);
  assert.equal(matchedSubmissions(tid,[{...entry,status:'preparing'}],history(turn)).length,0);
  assert(!('internalSubmission' in publicSubmission(entry)));
});

test('R1: follow the saved history anchor, steer target and actual dispatch method',()=>{
  const start=receipt({prior:'older'});
  const old={id:'older',status:'completed',items:[]};
  assert.equal(matchedSubmissions(tid,[start.entry],history(old,start.turn)).length,1);
  assert.equal(matchedSubmissions(tid,[start.entry],history(start.turn,old)).length,0);
  assert.equal(matchedSubmissions(tid,[start.entry],history(start.turn)).length,0);
  const steer=receipt({method:'turn/steer',steerId:'turn-1'});
  assert.equal(matchedSubmissions(tid,[steer.entry],history(steer.turn)).length,1);
  assert.equal(matchedSubmissions(tid,[steer.entry],history({...steer.turn,id:'different'})).length,0);
  const continued=receipt({steerId:'older',method:'turn/start',prior:'older'});
  assert.equal(matchedSubmissions(tid,[continued.entry],history(old,continued.turn)).length,1);
});

test('R1: key order is not identity, but model, skills, attachment version and operation are',()=>{
  const base={input:[{type:'text',text:'question'}],model:'a',skills:[{id:'s',revision:1}]};
  const refs=[{id:'image',version:'v1'}];
  const fp=requestDigest(base,refs,false);
  assert.equal(requestDigest({skills:[{revision:1,id:'s'}],model:'a',input:base.input},refs,false),fp);
  assert.notEqual(requestDigest({...base,model:'b'},refs,false),fp);
  assert.notEqual(requestDigest({...base,skills:[{id:'s',revision:2}]},refs,false),fp);
  assert.notEqual(requestDigest(base,[{...refs[0],version:'v2'}],false),fp);
  assert.notEqual(requestDigest(base,refs,true),fp);
});

test('R1: tracked starts stay fenced until matching receipt, even with ordered events',async t=>{
  let attempt,requests=0;
  const f=fixture(t,method=>{
    if(method==='thread/read')return history(attempt.turn);
    requests++;
    if(requests===1){f.started('turn-1');throw Error(timeout);}
    return {turn:{id:'next'}};
  });
  await assert.rejects(f.start(undefined,stamp=>{attempt=receipt({stamp});}),/timeout/);
  f.finished('turn-1');
  await f.read();
  assert.equal(f.active(),1);
  await assert.rejects(f.start(),/THREAD_BUSY/);
  assert.equal(requests,1,'a check does not resubmit');
  const [{attempt:stamp,turnId,status}]=matchedSubmissions(tid,[attempt.entry],history(attempt.turn));
  const reconcile=token=>f.manager.reconcileTurn(uid,tid,token,turnId,status);
  assert.equal(reconcile({...stamp,reservationId:'stale'}),false);
  assert.equal(reconcile({...stamp,workerEpoch:'stale'}),false);
  assert.equal(f.manager.reconcileTurn('other-user',tid,stamp,turnId,status),false);
  assert.equal(f.active(),1);
  assert.equal(reconcile(stamp),true);
  assert.equal(f.active(),0);
  await f.start();
  assert.equal(reconcile(stamp),false,'a stale receipt cannot free a new reservation');
  f.finished('turn-1');
  assert.equal(f.manager.activeTurnId(uid,tid),'next');
  f.finished('next');
  assert.equal(f.active(),0);
  assert.equal(requests,2);
});

test('R1: positive in-progress evidence remains cancellable until terminal evidence',async t=>{
  let stamp;
  const f=fixture(t,method=>{
    if(method==='turn/start')throw Error('write EPIPE');
    if(method==='turn/interrupt')return {};
    return history({id:'live',status:'interrupted'});
  });
  await assert.rejects(f.start(undefined,token=>{stamp=token;}),/EPIPE/);
  assert.equal(f.active(),1,'a transport failure is not rejection');
  assert(f.manager.reconcileTurn(uid,tid,stamp,'live','inProgress'));
  assert.equal(f.manager.activeTurnId(uid,tid),'live');
  assert(!f.manager.reconcileTurn(uid,tid,stamp,'different','completed'));
  await f.rpc.request('turn/interrupt',{threadId:tid,turnId:'live'});
  assert.equal(f.active(),1,'cancel acknowledgement alone is not terminal evidence');
  await f.read();
  assert.equal(f.active(),0);
});

test('R1: untracked starts cannot be matched to a previous completion, multiple starts or a late read',async t=>{
  let current={id:'first',status:'completed'},attempt=0;
  const f=fixture(t,method=>{
    if(method==='thread/read')return history(current);
    if(++attempt===1)return {turn:{id:'first'}};
    throw Error(timeout);
  });
  await f.start(); f.finished('first');
  await assert.rejects(f.start(),/timeout/);
  f.started('first');f.finished('first');await f.read();
  assert.equal(f.active(),1);
  f.started('ambiguous');f.started('second');f.finished('second');
  current={id:'second',status:'completed'};await f.read();
  assert.equal(f.active(),1);
});

test('R1: failed dispatch fence and cancelled wait never send or leak a reservation',async t=>{
  let sends=0;
  const f=fixture(t,()=>({turn:{id:'t'+(++sends)}}));
  await assert.rejects(f.start(undefined,()=>{throw Error('persistence timeout before submission');}),/persistence timeout/);
  assert.equal(sends,0);assert.equal(f.active(),0);
  await f.start();let cancelled=false,stamped=false;
  const pending=f.rpc.request('turn/start',{threadId:'queue'},()=>{if(cancelled)throw Error('QUEUE_CANCELLED');},()=>{stamped=true;});
  cancelled=true;f.finished('t1');
  await assert.rejects(pending,/QUEUE_CANCELLED/);
  assert.equal(sends,1);assert.equal(stamped,false);assert.equal(f.active(),0);
});

test('R1: queue expiry is distinct from a lost acknowledgement',async()=>{
  const waiting=new SubmissionDeadline(10,500);
  waiting.arm(false);
  await assert.rejects(waiting.expired,/SUBMISSION_QUEUE_TIMEOUT/);
  assert.throws(()=>waiting.arm(true),/SUBMISSION_CANCELLED/);
  const dispatched=new SubmissionDeadline(10,25);
  dispatched.arm(false);dispatched.arm(true);
  await assert.rejects(dispatched.expired,/结果未知/);
  dispatched.close();
});

test('R1: stale Worker callbacks and dispatch stamps cannot settle a replacement',async t=>{
  let oldStamp,newStamp;
  const f=fixture(t,()=>{throw Error(timeout);});
  await assert.rejects(f.start(undefined,stamp=>{oldStamp=stamp;}),/timeout/);
  const bridge=f.bridges[0];
  f.emit('gateway/runtimeUnavailable',{});
  assert.equal(f.active(),1,'keep capacity until process cleanup is confirmed');
  assert.equal(f.manager.currentEpoch(uid),undefined);
  f.manager.exited(uid,bridge);
  await assert.rejects(f.start(undefined,stamp=>{newStamp=stamp;}),/timeout/);
  assert.notEqual(oldStamp.workerEpoch,newStamp.workerEpoch);
  assert.equal(f.manager.currentEpoch(uid),newStamp.workerEpoch);
  f.emit('turn/completed',{turn:{id:'new',status:'completed'}},bridge);
  assert(!f.manager.reconcileTurn(uid,tid,oldStamp,'new','completed'));
  assert(f.manager.reconcileTurn(uid,tid,newStamp,'new','inProgress'));
  assert.equal(f.active(),1);
  f.finished('new','failed');
  assert.equal(f.active(),0);
});

for(const earlyPause of [false,true])test('R1: accepting an early completion preserves the next automatic turn, early pause='+earlyPause,async t=>{
  let stamp;
  const f=fixture(t,()=>{throw Error(timeout);});
  await assert.rejects(f.start(undefined,token=>{stamp=token;}),/timeout/);
  f.started('manual');
  f.emit('thread/goal/updated',{goal:{status:'active'}});
  f.finished('manual');
  f.started('auto');
  if(earlyPause)f.emit('thread/goal/updated',{goal:{status:'paused'}});
  assert(f.manager.reconcileTurn(uid,tid,stamp,'manual','completed'));
  assert.equal(f.manager.activeTurnId(uid,tid),'auto');
  f.emit('thread/goal/updated',{goal:{status:'paused'}});
  assert.equal(f.active(),1);
  f.finished('auto','interrupted');
  assert.equal(f.active(),0);
});
