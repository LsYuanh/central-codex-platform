// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// T04. No model, network or device. Exercise the pinned native rejection shape.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isNoActiveTurn,steerOrStart} from '../../services/central-gateway/src/steering.ts';

const params={threadId:'thread-A',expectedTurnId:'turn-A',input:[{type:'text',text:'addition'}]};
const failed=detail=>Error('App Server request failed: '+JSON.stringify(detail));
const reject=failed({code:-32600,message:'no active turn to steer'});
const completed={id:'turn-A',status:'completed',items:[]};
const idle={id:'thread-A',status:{type:'idle'},turns:[completed]};
const scenario=async({steer=reject,thread=idle,start={turn:{id:'B'}},stopAt}={})=>{
  const calls=[];
  let stopped=false;
  const result=await steerOrStart(async(method,data)=>{
    calls.push(method);
    assert.equal(data.threadId,'thread-A');
    if(stopAt===method)stopped=true;
    if(method==='thread/read'){
      assert.equal(data.includeTurns,true);
      if(thread instanceof Error)throw thread;
      return {thread};
    }
    assert.deepEqual(data.input,params.input);
    assert.equal(data.expectedTurnId,method==='turn/steer'?'turn-A':undefined);
    const value=method==='turn/steer'?steer:start;
    if(value instanceof Error)throw value;
    return value;
  },params,()=>stopped).catch(error=>error);
  return {calls,result};
};
test('accepted steer stays on the same turn even if completion or stop arrives first',async()=>{
  for(const stopAt of [undefined,'turn/steer']){
    assert.deepEqual(await scenario({steer:{turnId:'turn-A'},stopAt}),{calls:['turn/steer'],result:{turnId:'turn-A',started:false}});
  }
});
test('positive history evidence outranks a conflicting late no-active error',async()=>{
  for(const confirmedAt of ['turn/steer','thread/read']){
    const calls=[];
    const result=await steerOrStart(async method=>{
      calls.push(method);
      if(method==='turn/steer')throw reject;
      return {thread:idle};
    },params,()=>false,()=>calls.includes(confirmedAt));
    assert.deepEqual(result,{turnId:'turn-A',started:false});
    assert.deepEqual(calls,confirmedAt==='turn/steer'?['turn/steer']:['turn/steer','thread/read']);
  }
});
test('a pinned no-active rejection and idle last completed turn qualify exactly once',async()=>{
  for(const steer of [reject,failed({code:-32600,message:'no active turn'})]){
    assert.equal(isNoActiveTurn(steer),true);
    assert.deepEqual(await scenario({steer}),{calls:['turn/steer','thread/read','turn/start'],result:{turnId:'B',started:true}});
  }
});
test('unrelated, ambiguous or malformed replies never enter the fallback path',async()=>{
  for(const steer of [
    failed({code:-32603,message:'no active turn to steer'}),
    failed({code:-32600,message:'no active turn to interrupt'}),
    failed({code:-32600,message:'no active turn to steer',data:{reason:'serverShuttingDown'}}),
    failed({message:'no active turn'}),failed({code:-32600,message:'expected active turn id A but found B'}),
    Error('App Server response timeout (turn/steer); result unknown, reconcile before retry'),
    Error('socket closed'),Error('App Server request failed: malformed'),{turnId:'B'},null,
  ]){
    const {calls,result}=await scenario({steer});
    assert.deepEqual(calls,['turn/steer'],String(steer));
    assert(result instanceof Error);
  }
});
test('evidence must identify the same thread, idle runtime and an unambiguous last successful turn',async()=>{
  for(const thread of [
    {...idle,id:'thread-B'},{...idle,id:undefined},null,
    ...['active','notLoaded','systemError','unknown'].map(type=>({...idle,status:{type}})),
    {...idle,status:undefined},{...idle,turns:[completed,completed]},
    ...['interrupted','failed','inProgress'].map(status=>({...idle,turns:[{...completed,status}]})),
    {...idle,turns:[{...completed,error:{message:'failed'}}]},
    {...idle,turns:[{id:'old',status:'in_progress'},completed]},
    {...idle,turns:[{id:'old',status:'unknown'},completed]},
    {...idle,turns:[completed,{...completed,id:'newer'}]},
    Error('history timeout'),
  ]){
    const {calls,result}=await scenario({thread});
    assert.deepEqual(calls,['turn/steer','thread/read'],JSON.stringify(thread));
    assert(result instanceof Error);
  }
});
test('stop during rejection or history blocks continuation without hiding the rejection',async()=>{
  for(const stopAt of ['turn/steer','thread/read']){
    const {calls,result}=await scenario({stopAt});
    assert.equal(result,reject);
    assert.deepEqual(calls,stopAt==='turn/steer'?['turn/steer']:['turn/steer','thread/read']);
  }
});
test('unconfirmed or reused continuation IDs cannot confirm or repeat the new turn',async()=>{
  const thread={...idle,turns:[{id:'old',status:'interrupted'},completed]};
  for(const start of [Error('send timeout'),reject,null,{turn:{id:''}},{turn:{id:'turn-A'}},{turn:{id:'old'}}]){
    const {calls,result}=await scenario({thread,start});
    assert.deepEqual(calls,['turn/steer','thread/read','turn/start']);
    assert(result instanceof Error,JSON.stringify(start));
  }
});
