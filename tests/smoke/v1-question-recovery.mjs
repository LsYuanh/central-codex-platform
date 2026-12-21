// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { QuestionRecovery } from '../../services/central-gateway/dist/question-recovery.js';

const events=[],replies=[];
const bridge={alive:true,respond:(id,result)=>replies.push({id,result})};
const scope={threadId:'thread',turnId:'turn',epoch:'worker-1',deviceId:'device',deviceKey:'key',workspaceRoot:'workspace'};
const incoming={scope,bridge,userId:'owner',method:'item/tool/requestUserInput',upstreamId:29,data:{threadId:scope.threadId,turnId:scope.turnId}};
const realNow=Date.now;
let now=realNow(),clientId='first',current=true;
const queue=new QuestionRecovery({
  current:()=>current,
  recipient:()=>clientId,
  send:(client,event)=>events.push({client,event}),
  audit:()=>{},
});
try{
  Date.now=()=>now;
  queue.receive(incoming);
  const first=events.at(-1).event;
  assert.equal(first.data.platformQuestion.remainingMs,120_000);
  assert.equal(queue.answer(first.requestId,'foreign',{answers:{}}),false);
  queue.suspend(()=>true);
  clientId=undefined;
  now+=50_000;
  queue.receive(incoming);
  assert.equal(queue.pending.size,1);
  assert.equal(events.length,2);
  clientId='second';
  queue.recover(scope.deviceId);
  const second=events.at(-1).event;
  assert.notEqual(second.requestId,first.requestId);
  assert.equal(second.data.platformQuestion.remainingMs,70_000);
  assert.equal(second.data.platformQuestion.id,first.data.platformQuestion.id);
  assert.equal(queue.answer(first.requestId,clientId,{answers:{}}),false);
  now+=70_000;
  assert.equal(queue.answer(second.requestId,clientId,{answers:{}}),false);
  assert.equal(events.at(-1).event.status,'timeout');
  assert.deepEqual(replies,[{id:29,result:{decision:'reject',reason:'approval_timeout'}}]);
  assert.equal(queue.pending.size,0);
  queue.receive(incoming);
  queue.suspend(()=>true);
  current=false;
  queue.recover(scope.deviceId);
  assert.equal(queue.pending.size,0);
  assert.equal(replies.at(-1).result.reason,'question_no_longer_admitted');
  current=true;
  queue.receive({...incoming,scope:undefined,data:{platformQuestion:{id:'untrusted'}}},clientId);
  assert.equal(events.at(-1).event.data.platformQuestion,undefined);
  queue.suspend(()=>true);
  assert.equal(replies.at(-1).result.reason,'client_disconnected');
  assert.equal(queue.pending.size,0);
  console.log('PASS user question deadline, duplicate request, fresh ticket, admission expiry and legacy fail-closed');
}finally{
  Date.now=realNow;
  queue.retire(()=>true);
}
