// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {crc32,deflateSync} from 'node:zlib';
import {ComputerTasks,computerContent} from '../../services/central-gateway/dist/computer-tasks.js';

const scope={clientId:'desktop',threadId:'thread',turnId:'interactive'};
const png={mime:'image/png',width:1,height:1,data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII='};
const active={automatic:true,sessionId:'one',phase:'active',version:'fresh',capture:png};
const ok=result=>({ok:true,result});
function fixture(beat=async()=>ok(active)){
  const calls=[];
  const task={...scope,sessionId:active.sessionId,validate:()=>{},send:async action=>{
    calls.push(action);
    return action==='stop'?ok({phase:'stopped'}):beat();
  }};
  return {tasks:new ComputerTasks(),task,calls};
}

test('chat receipts keep image data out of text and validate the declared PNG dimensions',()=>{
  const [text,image]=computerContent(ok(active));
  assert.equal(image.type,'inputImage');
  assert.equal(image.imageUrl,'data:image/png;base64,'+png.data);
  assert(!text.text.includes(png.data));
  assert.equal(JSON.parse(text.text).result.frame.width,1);
  const window={...active,target:{rect:[-1280,-480,-640,0]},controls:[{rect:[-1200,-465,-1110,-410]}]};
  const item=computerContent(ok(window))[0];
  assert.deepEqual(JSON.parse(item.text).result.controls[0].imagePoint,{x:0,y:0});
  assert(!('imagePoint' in window.controls[0]));
  assert.equal(computerContent(ok({phase:'stopped'})).length,1);
  for(const patch of [{mime:'image/jpeg'},{height:2},{width:0},{data:'bad'},
      {data:png.data+' '},{data:png.data.slice(0,-4)+'AAAA'}]){
    assert.throws(()=>computerContent(ok({...active,capture:{...png,...patch}})),/CAPTURE_INVALID/);
  }
  assert.throws(()=>computerContent(ok({...active,phase:'paused'})),/CAPTURE_INVALID/);
  assert.throws(()=>computerContent({ok:false,result:active}),/CAPTURE_INVALID/);
});

test('scaled window points use image pixels even on a display left of the main screen',()=>{
  // A 4K window is returned at half resolution. Use an actual grayscale PNG
  // so a swapped width, off-by-one edge or wrong origin fails this check.
  const width=1920,height=1080,header=Buffer.alloc(13);
  header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;
  const chunk=(kind,data)=>{
    const part=Buffer.concat([Buffer.alloc(4),Buffer.from(kind),data,Buffer.alloc(4)]);
    part.writeUInt32BE(data.length);
    part.writeUInt32BE(crc32(part.subarray(4,-4)),part.length-4);
    return part;
  };
  const data=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(Buffer.alloc(height*(width+1)))),chunk('IEND',Buffer.alloc(0))]).toString('base64');
  const view={...active,capture:{...png,width,height,data},target:{rect:[-3840,-1080,0,1080]},
    controls:[{rect:[-3690,-1010,-3630,-970]},{rect:[-2,1078,0,1080]},{rect:[-3850,-900,-3600,-800]}]};
  const [receipt]=computerContent(ok(view));
  const controls=JSON.parse(receipt.text).result.controls;
  assert.deepEqual(controls.map(c=>c.imagePoint),[{x:90,y:45},{x:1919,y:1079},undefined]);
  assert.equal(view.controls[0].imagePoint,undefined);
});

test('only the original client and active session may act, finish and select the next app',async()=>{
  const {tasks,task,calls}=fixture();
  assert.throws(()=>tasks.check(scope,'click',active),/CONSENT_REQUIRED/);
  await tasks.open(task);
  tasks.check(scope,'click',active);
  assert.throws(()=>tasks.check(scope,'useApp',{}),/BUSY/);
  assert.throws(()=>tasks.check(scope,'type',{sessionId:'old'}),/SESSION_CHANGED/);
  assert.throws(()=>tasks.check({...scope,clientId:'other'},'status',{}),/SESSION_CHANGED/);
  tasks.disconnect('other');
  tasks.check(scope,'finish',active);
  tasks.result(scope,'finish',ok({phase:'stopped'}));
  assert.deepEqual(calls,['heartbeat']);
  tasks.check(scope,'useApp',{});
  const next={...task,sessionId:'two',send:async()=>ok({...active,sessionId:'two'})};
  await tasks.open(next);
  assert.throws(()=>tasks.check(scope,'click',active),/SESSION_CHANGED/);
  tasks.stop(scope.threadId,scope.turnId);
});

test('a cancelled or disconnected task cannot forward a late initial image',async()=>{
  for(const cancel of ['stop','disconnect','abort']){
    const pending=Promise.withResolvers();
    const {tasks,task,calls}=fixture(()=>pending.promise);
    const opening=tasks.open(task);
    if(cancel==='stop')tasks.stop(scope.threadId,scope.turnId);
    if(cancel==='disconnect')tasks.disconnect(scope.clientId);
    if(cancel==='abort')tasks.abort(scope);
    pending.resolve(ok(active));
    await assert.rejects(opening,/STOPPED/);
    assert.deepEqual(calls,['heartbeat','stop']);
    if(cancel!=='stop')assert.throws(()=>tasks.check(scope,'useApp',{}),/TAKEN_OVER/);
    assert.throws(()=>tasks.result(scope,'click',ok(active)),/STOPPED/);
  }
});

test('failed approval, expired worker, takeover or malformed receipt closes the device once',async()=>{
  for(const response of [ok({...active,phase:'paused',reason:'COMPUTER_USER_TAKEOVER'}),
      ok({...active,sessionId:'stale'}),ok({...active,capture:null}),{ok:false,errorCode:'COMPUTER_REVOKED'}]){
    const {tasks,task,calls}=fixture(async()=>response);
    await assert.rejects(tasks.open(task),/COMPUTER_/);
    assert.deepEqual(calls,['heartbeat','stop']);
    assert.throws(()=>tasks.check(scope,'useApp',{}),/TAKEN_OVER/);
    tasks.check({...scope,turnId:'future'},'useApp',{});
  }
  const {tasks,task,calls}=fixture();
  task.validate=()=>{throw Error('WORKER_LOST');};
  await assert.rejects(tasks.open(task),/WORKER_LOST/);
  assert.deepEqual(calls,['stop']);
});

test('a local preview binds consent to one operation and can never complete after a takeover',async()=>{
  const approval={sessionId:active.sessionId,version:active.version,approved:true,operationId:'op'};
  for(const change of [{approved:false},{sessionId:'other'},{version:'old'},{operationId:'other'}]){
    const {tasks,task,calls}=fixture();
    await tasks.open(task);
    await assert.rejects(tasks.review(scope,'click','op',active,async()=>ok({...approval,...change})),/REVOKED/);
    assert.deepEqual(calls,['heartbeat','stop']);
  }
  const {tasks,task}=fixture();
  await tasks.open(task);
  assert(await tasks.review(scope,'click','op',active,async()=>ok(approval)));
  await assert.rejects(tasks.review(scope,'click','op',active,async()=>{
    tasks.disconnect(scope.clientId);
    return ok(approval);
  }),/STOPPED/);
});

test('a post-tool hook cannot forward an old frame after local revocation or an app switch',async()=>{
  const {tasks,task}=fixture();
  await tasks.open(task);
  const frame=ok(active);
  tasks.result(scope,'screenshot',frame);
  assert.equal(tasks.content(scope,frame)[1].type,'inputImage');
  assert.throws(()=>tasks.content({...scope,clientId:'other'},frame),/STOPPED/);
  tasks.result(scope,'finish',ok({phase:'stopped'}));
  assert.throws(()=>tasks.content(scope,frame),/STOPPED/);
  const next={...active,sessionId:'two'};
  await tasks.open({...task,sessionId:next.sessionId,send:async()=>ok(next)});
  assert.throws(()=>tasks.content(scope,frame),/STOPPED/);
  tasks.abort(scope);
  assert.throws(()=>tasks.content(scope,ok(next)),/STOPPED/);
  assert.equal(tasks.content(scope,ok({phase:'paused',automatic:true,applied:true})).length,1);
});

test('late or mismatched action results cannot revive the task',async()=>{
  for(const result of [ok({...active,phase:'paused'}),ok({...active,sessionId:'other'}),{ok:false}]){
    const {tasks,task,calls}=fixture();
    await tasks.open(task);
    if(result.result?.sessionId==='other')assert.throws(()=>tasks.result(scope,'click',result),/SESSION_CHANGED/);
    else tasks.result(scope,'click',result);
    assert.throws(()=>tasks.check(scope,'useApp',{}),/TAKEN_OVER/);
    tasks.stop(scope.threadId);
    assert.deepEqual(calls,['heartbeat','stop']);
  }
});
