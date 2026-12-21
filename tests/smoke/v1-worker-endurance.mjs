// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// T20. Real Node child processes and stdio, a synthetic Worker protocol only.
// The child inherits no account, model, gateway or device credentials.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {createHistogram} from 'node:perf_hooks';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {WorkerManager} from '../../services/central-gateway/dist/worker-manager.js';

function fixture() {
  const owner = process.argv[3];
  const send = data => process.stdout.write(JSON.stringify(data)+'\n');
  let stalled;
  const input = createInterface({input:process.stdin});
  input.on('line', line => {
    const {id,method,params:p} = JSON.parse(line);
    const threadId = p.threadId;
    const turn = {id:'turn-'+threadId,status:'inProgress'};
    const event = (name,status) => send({method:name,params:{threadId,turn:{...turn,status}}});
    const reply = result => send({id,result:{owner,pid:process.pid,rss:process.memoryUsage.rss(),...result}});
    if (method === 'fixture/crash') process.exit(23);
    if (method === 'initialize') return reply({home:process.env.CODEX_HOME,cwd:process.cwd()});
    if (method === 'turn/interrupt') {
      event('turn/completed','interrupted');
      reply({interrupted:true});
      if (stalled) { setTimeout(stalled,40); stalled=undefined; }
      return;
    }
    if (p.stall) { stalled=()=>reply({released:true});return; }
    if (method !== 'turn/start') return setTimeout(()=>reply({read:threadId}),p.ms??1);
    event('turn/started','inProgress');
    if (p.lostAck) {
      event('turn/completed','completed');
      return send({id,error:'RPC_TIMEOUT'});
    }
    if (p.hold) return reply({turn});
    setTimeout(()=>{
      if (p.early) event('turn/completed','completed');
      reply({turn});
      if (!p.early) event('turn/completed','completed');
    },p.ms??2);
  });
  // close() only requests termination. Leave a real gap before confirmed exit.
  input.on('close',()=>setTimeout(()=>process.exit(0),45));
}

if (process.argv[2]==='--fixture') fixture();
else if (process.argv.includes('--help')) console.log('node [--expose-gc] tests/smoke/v1-worker-endurance.mjs [--seconds 30]  (e.g. --seconds 3600)');
else {
  const arg=process.argv.slice(2);
  const seconds=arg.length===0 ? 30 : Number(arg.length===2 && arg[0]==='--seconds' ? arg[1] : arg.length===1 && arg[0].startsWith('--seconds=') ? arg[0].slice(10) : NaN);
  assert(Number.isSafeInteger(seconds)&&seconds>0,'Expected --seconds followed by a positive integer');
  await exercise(seconds);
}

async function exercise(seconds) {
  await mkdir('target',{recursive:true});
  const output=await mkdtemp(resolve('target/v1-worker-endurance-'));
  const users=['first','second','third'];
  const started=performance.now(), live=new Set(), managers=new Set();
  const counts={starts:0,exits:0,crashes:0,rounds:0,turns:0,cancelled:0,controls:0,reconciled:0};
  const streamsBeforeHandoff={};
  const peak={processes:0,processHandles:0,activeTurns:0,queue:0,oldestWaitMs:0,childRss:0,heap:0,rss:0,pipes:0};
  const checkpoints=[];
  const observed=new Set();
  const byOwner=Object.fromEntries(users.map(user=>[user,{interactive:0,background:0}]));
  const timings=Object.fromEntries(['cold','warm','interactive','background','control','cancel','close','rotation','promotion'].map(k=>[k,createHistogram()]));
  const measure=(name,since)=>timings[name].record(Math.max(1,Math.round((performance.now()-since)*1000)));
  const metrics=()=>Object.fromEntries(Object.entries(timings).map(([name,h])=>[name,{samples:h.count,p50:h.count?h.percentile(50)/1000:null,p95:h.count?h.percentile(95)/1000:null,max:h.count?h.max/1000:null}]));
  let failure,sequence=0,checks=0;
  const progress=label=>{checks++;console.log('PASS '+label);};
  const until=async(check,label,timeout=10000)=>{
    const deadline=performance.now()+timeout;
    while(!check()){
      if(failure)throw failure;
      assert(performance.now()<deadline,'Timeout waiting for '+label);
      await delay(5);
    }
  };
  const within=async(promise,label,timeout=10000)=>{
    let timer;
    try{return await Promise.race([promise,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('Timeout waiting for '+label)),timeout);
    })]);}finally{clearTimeout(timer);}
  };
  function resources(){
    const info=process.getActiveResourcesInfo(), memory=process.memoryUsage();
    return {children:live.size,processHandles:info.filter(n=>n==='ProcessWrap').length,
      // RSS also covers committed heap pages and native pipe buffers.
      // arrayBuffers is included in external, so never sum the two.
      pipes:info.filter(n=>n==='PipeWrap').length,heap:memory.heapUsed,rss:memory.rss,
      heapTotal:memory.heapTotal,external:memory.external,arrayBuffers:memory.arrayBuffers};
  }
  // Opt-in heap diagnostics. The normal endurance run never forces GC.
  // V8 can retain committed pages even after the bridge objects are gone.
  function afterCollection(){
    if(!globalThis.gc)return undefined;
    globalThis.gc();
    for(const weak of observed)if(!weak.deref())observed.delete(weak);
    return {...resources(),reachableBridges:observed.size};
  }
  function sample(m){
    const rows=m.snapshot(), work=m.workload(), r=resources();
    const turns=rows.reduce((n,row)=>n+row.activeTurns,0);
    assert(turns<=1,'global turn quota exceeded');
    assert(rows.every(row=>row.pendingRequests>=0 && row.activeTurns>=0));
    peak.processes=Math.max(peak.processes,r.children);
    peak.activeTurns=Math.max(peak.activeTurns,turns);peak.queue=Math.max(peak.queue,work.queuedRequests);
    peak.oldestWaitMs=Math.max(peak.oldestWaitMs,work.oldestWaitMs);
    for(const key of ['heap','rss','pipes','processHandles'])peak[key]=Math.max(peak[key],r[key]);
  }
  function idle(m){
    assert.deepEqual(m.workload(),{queuedRequests:0,oldestWaitMs:0,unconfirmedTurns:0});
    assert(m.snapshot().every(row=>!row.starting&&!row.stopping&&!row.activeTurns&&!row.pendingRequests));
    assert.equal([...live].reduce((n,b)=>n+b.pending.size,0),0);
  }
  console.log('T20 isolated stdio endurance, requested seconds '+seconds);
  const baseline=resources();
  const settled=async()=>{
    await until(()=>{
      const r=resources();
      return !r.children && r.processHandles<=baseline.processHandles && r.pipes<=baseline.pipes;
    },'owned processes, handles and pipes to return to baseline');
    if(failure)throw failure;
  };

  class Bridge {
    pending=new Map();
    alive=true;
    enforcedRuntimeReady=false;
    constructor(m,user,paths){
      this.user=user;this.paths=paths;
      const child=this.child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--fixture',user],{
        cwd:paths.directory,windowsHide:true,stdio:['pipe','pipe','pipe'],
        env:{SystemRoot:process.env.SystemRoot,HOME:paths.home,USERPROFILE:paths.home,CODEX_HOME:paths.home,TEMP:paths.directory,TMP:paths.directory},
      });
      this.pid=child.pid; counts.starts++;live.add(this);
      if(globalThis.gc)observed.add(new WeakRef(this));
      this.closed=new Promise(resolve=>child.once('close',code=>{
        if(code===23)counts.crashes++;
        else if(code!==0)failure??=Error('Unexpected fixture exit '+code);
        this.alive=false;
        if(this.closing)measure('close',this.closing);
        for(const {reject,timer} of this.pending.values()){clearTimeout(timer);reject(Error('FIXTURE_EXIT'));}
        this.pending.clear();
        live.delete(this);counts.exits++;
        resolve();
      }));
      child.on('error',error=>{failure??=error;});
      child.stderr.on('data',chunk=>{failure??=Error('Fixture stderr '+chunk.toString().slice(0,300));});
      child.stdin.on('error',error=>{if(!this.closing)failure??=error;});
      createInterface({input:child.stdout}).on('line',line=>{
        let p;
        try{
          const msg=JSON.parse(line);
          if(!msg.id){m.notification(user,this,msg);return;}
          p=this.pending.get(msg.id);assert(p,'unmatched or duplicate response');
          this.pending.delete(msg.id);clearTimeout(p.timer);
          if(msg.error){p.reject(Error(msg.error));return;}
          const result=msg.result;
          assert.equal(result.owner,user);assert.equal(result.pid,this.pid);
          peak.childRss=Math.max(peak.childRss,result.rss);
          if(p.method==='initialize'){
            assert.equal(result.home,paths.home);assert.equal(result.cwd,paths.directory);
            this.enforcedRuntimeReady=true;
          }
          p.resolve(result);
        }catch(e){failure??=e;p?.reject(e);}
      });
    }
    request(method,params){
      assert(this.alive&&!this.closing,'dispatch after stop');
      const id=++sequence;
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{this.pending.delete(id);reject(Error('Fixture timeout '+method));},9000);
        this.pending.set(id,{resolve,reject,timer,method});
        this.child.stdin.write(JSON.stringify({id,method,params})+'\n');
      });
    }
    respond(){assert.fail('unexpected approval');}
    close(){
      if(this.closing)return;
      this.closing=performance.now();this.alive=false;this.child.stdin.end();
    }
  }
  function make(maxWorkers=3,cooldownMs=0){
    const m=new WorkerManager({root:join(output,'workers'),perUser:true,maxWorkers,maxRequests:1,perUserTurns:1,totalTurns:1,idleMs:30_000,cooldownMs,
      event(){},create(user,paths){
        assert(live.size<maxWorkers,'process slot reused before confirmed exit');
        assert(![...live].some(b=>b.user===user),'overlapping generations');
        return new Bridge(m,user,paths);
      }});
    managers.add(m);
    return m;
  }
  async function finish(m){
    idle(m);assert(m.quiesceIfIdle());
    await assert.rejects(m.forUser(users[0]).request('thread/list',{}),/CENTRAL_UPDATING/);
    await m.drain(6000);
    await settled();assert.equal(m.snapshot().length,0);
    managers.delete(m);
  }
  const warm=async(m,user)=>{
    const since=performance.now(), rpc=m.forUser(user);
    const info=await rpc.request('initialize',{});
    measure('cold',since);
    const next=performance.now(),again=await rpc.request('thread/list',{});
    measure('warm',next);assert.equal(info.pid,again.pid);
  };
  async function pressure(kind){
    const m=make(1,5000);
    await warm(m,users[0]);
    let run=true,dispatched=0,serial=0;
    const streams=Array.from({length:4},async()=>{
      while(run){
        const id='hot-'+(++serial);
        await m.forUser(users[0]).request(kind,{threadId:id,ms:6});
        dispatched++;
      }
    });
    const since=performance.now();
    const peer=m.forUser(users[1]).request('thread/list',{});
    try {
      await within(Promise.race([peer,Promise.all(streams)]),'cold user behind a sustained '+kind+' stream',6000);
      measure('rotation',since);
      streamsBeforeHandoff[kind]=dispatched;
      assert(dispatched>0);assert.equal((await peer).owner,users[1]);
    } catch(error) {
      console.error(JSON.stringify({kind,dispatched,workload:m.workload()}));
      throw error;
    } finally {
      run=false;
      await within(Promise.allSettled([...streams,peer]),'pressure drain');
    }
    await Promise.all(streams);
    await until(()=>!m.hasActiveThreads(()=>true),'pressure turns completed');
    await finish(m);
    progress('new user admitted under continuous '+kind+' load, confirmed process handoff');
  }
  async function reservations(){
    const m=make(1,1000),a=m.forUser(users[0]),b=m.forUser(users[1]);
    await warm(m,users[0]);
    const epoch=m.currentEpoch(users[0]);
    let stamp,cancel=false,escaped=false;
    await assert.rejects(a.request('turn/start',{threadId:'unknown',lostAck:true},undefined,s=>{stamp=s;}),/RPC_TIMEOUT/);
    const pending=assert.rejects(b.request('thread/list',{},()=>{if(cancel)throw Error('CANCELLED');},()=>{escaped=true;}),/CANCELLED/);
    await delay(1100);
    assert.equal(m.currentEpoch(users[0]),epoch);assert.equal(m.workload().unconfirmedTurns,1);
    assert(!escaped&&!m.quiesceIfIdle());
    await within(a.request('thread/read',{threadId:'unknown'}),'read for reconciliation',1500);
    cancel=true;await within(pending,'cancelled cold user');counts.cancelled++;
    assert(m.reconcileTurn(users[0],'unknown',stamp,'turn-unknown','completed'));counts.reconciled++;
    await a.request('thread/list',{});
    assert.equal(m.currentEpoch(users[0]),epoch);assert(!escaped);
    // Pressure must never kill a long-running turn. A control request can
    // still release it, after which the next owner can use the process slot.
    const held=await a.request('turn/start',{threadId:'manual',hold:true});
    const peer=b.request('thread/list',{});
    await delay(1100);
    assert.equal(m.currentEpoch(users[0]),epoch);assert(!m.currentEpoch(users[1]));
    await within(a.request('thread/list',{}),'inspect a running turn under pressure',1500);
    const interrupt=await within(a.request('turn/interrupt',{threadId:'manual',turnId:held.turn.id}),'interrupt during handoff',2000);
    assert(interrupt.interrupted);counts.controls++;
    assert.equal((await within(peer,'post-interrupt handoff')).owner,users[1]);
    await finish(m);
    progress('pressure retains active and uncertain turns, cancellation withdraws handoff, interrupt remains available');
  }
  async function aging(){
    const m=make();
    await Promise.all(users.map(owner=>warm(m,owner)));
    let running=true;
    const streams=users.flatMap(owner=>Array.from({length:2},async()=>{
      while(running)await m.forUser(owner).request('thread/list',{ms:8});
    }));
    const background=users.map(async(owner,i)=>{
      const since=performance.now();
      await m.forUser(owner,'background').request(i===0?'thread/read':'turn/start',{threadId:'aged-'+i,early:true});
      measure('promotion',since);
    });
    try{await within(Promise.race([Promise.all(background),Promise.all(streams)]),'aged background work under constant interactive traffic',9500);}
    finally{running=false;await Promise.allSettled([...streams,...background]);}
    await Promise.all([...streams,...background]);await finish(m);
    progress('background reads and turns made progress under continuous interactive traffic');
  }
  async function controls(m){
    const a=m.forUser(users[0]), b=m.forUser(users[1]);
    const threadId='controlled';
    const turn=await a.request('turn/start',{threadId,hold:true});
    let released=false,cancel=false,escaped=false;
    const stalled=a.request('thread/list',{stall:true}).then(()=>{released=true;});
    const abandoned=b.request('turn/start',{threadId:'cancelled'},()=>{if(cancel)throw Error('CANCELLED');},()=>{escaped=true;});
    const cancellation=assert.rejects(abandoned,/CANCELLED/);
    assert(m.workload().queuedRequests>0);assert(!m.quiesceIfIdle());sample(m);
    let since=performance.now();cancel=true;await within(cancellation,'cancel queued request',2000);
    measure('cancel',since);counts.cancelled++;assert(!escaped);
    since=performance.now();
    const control=await within(a.request('turn/interrupt',{threadId,turnId:turn.turn.id}),'control bypass',2000);
    assert(control.interrupted&&!released);measure('control',since);counts.controls++;
    await stalled;
    let stamp;
    await assert.rejects(a.request('turn/start',{threadId:'lost',lostAck:true},undefined,value=>{stamp=value;}),/RPC_TIMEOUT/);
    assert.equal(m.workload().unconfirmedTurns,1);assert(!m.quiesceIfIdle());
    assert(!m.reconcileTurn(users[0],'lost',{...stamp,workerEpoch:'stale'},'turn-lost','completed'));
    assert(m.reconcileTurn(users[0],'lost',stamp,'turn-lost','completed'));counts.reconciled++;
    idle(m);
  }
  async function round(m) {
    await Promise.all(users.map(owner=>warm(m,owner)));
    await controls(m);
    const dispatched=new Set(),order=[],wave=[];
    for (const owner of users)for(let i=0;i<10;i++){
      const kind=i%3===1?'background':'interactive';
      const id=owner+'-'+counts.rounds+'-'+i,since=performance.now();
      wave.push(m.forUser(owner,kind).request('turn/start',{threadId:id,early:i%2===0},undefined,()=>{
        assert(!dispatched.has(id),'duplicate turn');dispatched.add(id);order.push(owner);
        measure(kind,since);sample(m);
      }).then(reply=>{
        assert.equal(reply.turn.id,'turn-'+id);byOwner[owner][kind]++;counts.turns++;
      }));
    }
    sample(m);assert(!m.quiesceIfIdle());
    await within(Promise.all(wave),'three-user turn wave');
    await until(()=>!m.hasActiveThreads(()=>true),'final completion');
    assert.equal(dispatched.size,wave.length);
    for(let i=0;i<order.length;i+=users.length)assert.equal(new Set(order.slice(i,i+users.length)).size,users.length,'owner starved during steady saturation');
    idle(m);counts.rounds++;
    if(counts.rounds%4===1)await assert.rejects(m.forUser(users[2]).request('fixture/crash',{}),/FIXTURE_EXIT/);
    const old=[...live];
    for(const owner of users)m.stopUser(owner);
    assert(!m.quiesceIfIdle(),'stop is not exit evidence');
    assert(m.snapshot().some(row=>row.stopping));
    await until(()=>!m.snapshot().length,'confirmed worker exit');
    assert(old.every(b=>b.child.exitCode!==null));
    await settled();idle(m);
  }
  async function checkpoint(){
    // Keep the report bounded even for a multi-hour run. Check handles and
    // pipes every round; memory is sampled because garbage collection varies.
    const elapsedMs=Math.round(performance.now()-started);
    if(!checkpoints.length || elapsedMs-checkpoints.at(-1).elapsedMs>=seconds*100){
      // Run after the round has released its array of child references.
      if(globalThis.gc)await delay(0);
      checkpoints.push({round:counts.rounds,elapsedMs,...resources(),afterCollection:afterCollection()});
      if(seconds>=60)console.log('T20 checkpoint '+JSON.stringify(checkpoints.at(-1)));
    }
  }
  async function shutdown(){
    const m=make(1);
    await warm(m,users[0]);
    await m.forUser(users[0]).request('turn/start',{threadId:'open',hold:true});
    const pending=assert.rejects(m.forUser(users[1]).request('thread/list',{}),/WORKER_MANAGER_UNAVAILABLE|WORKER_STOPPING/);
    assert(!m.quiesceIfIdle());
    await assert.rejects(m.drain(1),/SHUTDOWN_TIMEOUT/);
    assert.equal(m.snapshot().length,1);
    await Promise.all([pending,m.drain(6000)]);
    await settled();idle(m);managers.delete(m);
    progress('bounded drain retains stopping slot, rejects queued work and waits for real exit');
  }

  let error;
  const sampler=setInterval(()=>{
    try{for(const manager of managers)sample(manager);}catch(e){failure??=e;}
  },100);
  try{
    // Bound each phase independently of the requested soak duration. If a
    // queue stalls, cleanup still closes its child pipes and records failure.
    await within(pressure('turn/start'),'turn pressure phase',20000);
    await within(pressure('thread/list'),'read pressure phase',20000);
    await within(reservations(),'reservation safety phase',20000);
    await within(aging(),'promotion phase',20000);
    const manager=make();
    do{
      await within(round(manager),'round '+(counts.rounds+1),30000);
      await checkpoint();
    }while(performance.now()-started<seconds*1000);
    await finish(manager);await shutdown();
    assert.equal(counts.starts,counts.exits);assert(counts.crashes>0);
    progress('control bypass, cancellation, no duplicate turns, stale generation, crash and resource recovery');
  } catch(e) {error=e;}
  finally{
    clearInterval(sampler);
    for(const manager of managers)manager.close();
    await Promise.allSettled([...managers].map(manager=>manager.drain(3000)));
    for(const bridge of live)if(bridge.child.exitCode===null)bridge.child.kill();
    await Promise.allSettled([...live].map(bridge=>bridge.closed));
  }
  error??=failure;
  const report={scope:'T20 WorkerManager with isolated process fixtures',ok:!error,seconds,elapsedMs:Math.round(performance.now()-started),checks,
    counts,streamsBeforeHandoff,byOwner,timingMs:metrics(),baseline,peak,checkpoints,final:resources(),afterCollection:afterCollection(),...(error?{failure:error.message}:{})};
  await writeFile(join(output,'result.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({...report,output}));
  if(error)throw error;
}
