// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Synthetic instants and owners only. No OS scheduler or user automation is created.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate as settle } from 'node:timers/promises';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { scheduleRule, nextOccurrence, previewOccurrences } from '../../services/central-gateway/dist/schedule-time.js';
import { ScheduleCoordinator } from '../../services/central-gateway/dist/schedules.js';
import { SqliteGatewayStore } from '../../services/central-gateway/dist/sqlite-store.js';
import { StateCatalog } from '../../services/central-gateway/dist/state-catalog.js';

const owner={userId:'schedule-fixture',deviceId:'fixture-device'};
const base=Date.UTC(2026,2,1,0,0);
const minute=60_000;
const clean=value=>JSON.parse(JSON.stringify(value));
const example=(extra={})=>({name:'Fixture only',prompt:'Check the isolated fixture',model:'test-model',
  requestId:randomUUID(),enabled:true,readOnly:true,rule:{kind:'interval',minutes:1,timeZone:'Asia/Shanghai'},...extra});
function fixture({extensions={},extra={}}={}) {
  let now=base,available={client:owner},saved=clean(extensions),fail=false;
  const records=new Map(), launches=[],stops=[],events=[];
  const host={
    extensions, persist(){ if(fail) throw Error('DISK_ERROR'); saved=clean(extensions); },
    notify(_who,run){ events.push([run.id,run.status]); },
    async authorize(client,threadId,model,readOnly,skills) {
      assert.equal(threadId,'root');
      return {...client,threadId,deviceKey:'installation',directory:'D:/test',permission:'auto',model,readOnly,skills,project:{id:'project',revision:3}};
    },
    available:()=>available,
    async launch(client,run,guard){
      assert.equal(client,owner);
      assert.equal(saved.schedules.runs.find(r=>r.id===run.id).status,'starting','claim must be durable before dispatch');
      guard();
      launches.push(clean(run));
      records.set(run.id,{id:'job-'+run.id,threadId:'child-'+run.id,turnId:'turn-'+run.id,status:'running',changedFiles:[]});
    },
    observe:run=>records.get(run.id),
    cancel(run){
      assert.equal(saved.schedules.runs.find(r=>r.id===run.id).status,'stopping');
      stops.push(run.id);
      const record=records.get(run.id);
      if(record)record.status='stopped';
    },
    async reconcile(){},
    ...extra,
  };
  const service=new ScheduleCoordinator(host,()=>now);
  const action=(action,fields={},client=owner)=>service.action(client,{threadId:'root',action,...fields});
  const save=async fields=>(await action('save',example(fields))).definition;
  const manual=async (def,key=randomUUID())=>(await action('run',{id:def.id,revision:def.revision,requestId:key})).run;
  const list=()=>action('list');
  const tick=async time=>{ now=time;service.tick();await settle(); };
  return {service,action,list,save,manual,tick,events,host,records,launches,stops,snapshot:()=>saved,
    failStorage(){fail=true;},setAvailable(state){available=state;},
    done(id,extras={}){Object.assign(records.get(id),{status:'completed',result:'Verified',...extras});}};
}

test('DST gaps skip nonexistent times, repeated civil minutes run once, intervals remain elapsed',()=>{
  const ny='America/New_York';
  const daily=at=>scheduleRule({kind:'daily',timeZone:ny,at},base);
  assert.equal(nextOccurrence(daily('02:30'),Date.parse('2026-03-07T08:00:00Z')),Date.parse('2026-03-09T06:30:00Z'));
  const repeated=previewOccurrences(daily('01:30'),Date.parse('2026-11-01T00:00:00Z'));
  assert.equal(repeated[0],Date.parse('2026-11-01T05:30:00Z'));
  assert.equal(repeated[1],Date.parse('2026-11-02T06:30:00Z'));
  const interval=scheduleRule({kind:'interval',minutes:60,timeZone:ny},repeated[0]);
  assert.equal(nextOccurrence(interval,repeated[0]),repeated[0]+60*minute);
  assert.throws(()=>scheduleRule({kind:'once',date:'2026-03-08',at:'02:30',timeZone:ny},base),/SCHEDULE_LOCAL_TIME_MISSING/);
  assert.throws(()=>scheduleRule({kind:'once',date:'2026-02-30',at:'12:00',timeZone:ny},base),/SCHEDULE_DATE_INVALID/);
  assert.throws(()=>scheduleRule({kind:'weekdays',at:'10:30',timeZone:'Fake/None'},base),/SCHEDULE_ZONE_INVALID/);
});

test('workdays, custom weekdays and one-off previews respect the exact IANA zone',async()=>{
  const {action,launches}=fixture();
  const preview=async rule=>(await action('preview',{rule:{timeZone:'Asia/Kathmandu',at:'09:00',...rule}})).instants;
  assert.equal((await preview({kind:'weekdays'}))[0],Date.parse('2026-03-02T03:15Z'));
  assert.equal((await preview({kind:'weekly',days:[3]}))[0],Date.parse('2026-03-04T03:15Z'));
  assert.deepEqual(await preview({kind:'once',date:'2026-03-05'}),[Date.parse('2026-03-05T03:15Z')]);
  assert.equal(launches.length,0);
});

test('uniqueness across manual duplicates, clock rollback, cold restart and missing admission receipt',async()=>{
  const f=fixture();
  const def=await f.save();
  const key=randomUUID(), manual=await f.manual(def,key);
  assert.equal((await f.manual(def,key)).id,manual.id);
  assert.equal(f.launches.length,1);
  f.done(manual.id);
  await f.tick(base+minute);
  assert.equal(f.launches.length,2);
  await f.tick(base);
  await f.tick(base+minute);
  assert.equal(f.launches.length,2);
  const restarted=fixture({extensions:f.snapshot()});
  await restarted.tick(base+minute);
  assert.equal(restarted.launches.length,0);
  const rows=(await restarted.list()).runs;
  assert.equal(rows[0].status,'unknown');
  assert.equal(rows[1].status,'succeeded');
  await restarted.tick(base+2*minute);
  assert.equal(restarted.launches.length,0,'unknown result blocks later writes');
  await restarted.action('reconcile',{runId:rows[0].id,acknowledge:true});
  await restarted.tick(base+2*minute);
  assert.equal(restarted.launches.length,1);
  assert.notEqual(restarted.launches[0].id,rows[0].id);
});

test('missed-policy skip/latest/queue, each occurrence retained, previous work never overlaps',async()=>{
  for(const missed of ['skip','latest','queue']){
    const f=fixture();
    await f.save({missed});
    await f.tick(base+4*minute+1);
    const state=await f.list();
    assert.equal(state.runs.length,4);
    assert.equal(f.launches.length,1);
    assert.equal(f.launches[0].dueAt,base+(missed==='queue'?1:4)*minute);
    assert.equal(state.runs.filter(r=>r.status==='skipped').length,missed==='queue'?0:3);
    f.done(f.launches[0].id);
    await f.tick(base+4*minute+2);
    assert.equal(f.launches.length,missed==='queue'?2:1);
  }
  const skip=fixture();
  await skip.save({overlap:'skip'});
  await skip.tick(base+minute);
  await skip.tick(base+2*minute);
  assert.equal((await skip.list()).runs[0].reason,'SCHEDULE_OVERLAP');
});

test('real exit waits for the original device, UI loss cancels an active attempt, approval is never auto-granted',async()=>{
  const f=fixture();
  await f.save({missed:'latest'});
  f.setAvailable({waiting:'waitingDevice',reason:'AGENT_OFFLINE'});
  await f.tick(base+minute);
  assert.equal((await f.list()).runs[0].status,'waitingDevice');
  await f.tick(base+2*minute);
  f.setAvailable({waiting:'waitingDesktop',reason:'SCHEDULE_DESKTOP_REQUIRED'});
  await f.tick(base+2*minute+1);
  assert.equal((await f.list()).runs[0].status,'waitingDesktop');
  assert.equal(f.launches.length,0);
  f.setAvailable({client:owner});
  await f.tick(base+2*minute+2);
  assert.equal(f.launches.length,1);
  const id=f.launches[0].id;
  f.records.get(id).approval={method:'device/operation',expiresAt:base+4*minute};
  await f.tick(base+2*minute+3);
  const pending=await f.list();
  assert.equal(pending.runs[0].status,'approval');
  assert.equal(pending.runs[0].execution.approval.expiresAt,base+4*minute);
  assert(pending.unread>0);
  await f.action('read',{runId:id});
  assert.equal((await f.list()).runs[0].unread,false);
  f.setAvailable({waiting:'waitingDesktop',reason:'SCHEDULE_DESKTOP_REQUIRED'});
  await f.tick(base+2*minute+4);
  await f.tick(base+2*minute+5);
  assert.deepEqual(f.stops,[id]);
  assert.equal((await f.list()).runs[0].status,'cancelled');
  f.setAvailable({client:owner});
  await f.tick(base+2*minute+6);
  assert.equal(f.launches.length,1);
});

test('edits preserve immutable running instructions and model, revoke applies immediately, no hidden cross-device controls',async()=>{
  const f=fixture();
  const d=await f.save({readOnly:false,skills:[{id:'approved',revision:1}]});
  const first=await f.manual(d);
  await assert.rejects(f.save({id:d.id,revision:d.revision}),/SCHEDULE_ACTIVE_CHOICE_REQUIRED/);
  const next=await f.save({id:d.id,revision:d.revision,running:'keep',prompt:'New instructions'});
  assert.equal(next.revision,2);
  await assert.rejects(f.action('pause',{id:d.id,revision:1}),/SCHEDULE_REVISION_CONFLICT/);
  const original=(await f.action('read',{runId:first.id})).run;
  assert.equal(original.snapshot.prompt,d.prompt);
  assert.deepEqual(original.snapshot.skills,[{id:'approved',revision:1}]);
  assert(!JSON.stringify(original).includes('installation'));
  for(const client of [{...owner,userId:'bob'},{...owner,deviceId:'other'}]){
    assert.deepEqual((await f.action('list',{},client)).runs,[]);
    await assert.rejects(f.action('cancel',{runId:first.id},client),/SCHEDULE_RUN_NOT_FOUND/);
    await assert.rejects(f.action('remove',{id:d.id,revision:2,running:'cancel'},client),/SCHEDULE_NOT_FOUND/);
  }
  await assert.rejects(f.action('save',example({permissionMode:'full'})),/SCHEDULE_REQUEST_INVALID/);
  await assert.rejects(f.action('save',example({deviceId:'fake-device'})),/SCHEDULE_REQUEST_INVALID/);
  f.setAvailable({waiting:'revoked',reason:'SCHEDULE_BINDING_CHANGED'});
  await f.tick(base+minute);
  assert.deepEqual(f.stops,[first.id]);
  await f.tick(base+2*minute);
  assert.equal(f.launches.length,1);
  assert.equal((await f.list()).definitions[0].enabled,false);
});

test('manual-only scheduling, revision checks, pause/resume, stop and removal preserve history',async()=>{
  const f=fixture(), entry=example({enabled:false});
  const d=(await f.action('save',entry)).definition;
  assert.equal((await f.action('save',entry)).definition.id,d.id);
  await f.tick(base+5*minute);
  assert.equal(f.launches.length,0);
  await f.manual(d);
  const paused=(await f.action('pause',{id:d.id,revision:1,running:'cancel'})).definition;
  assert.equal(f.stops.length,1);
  await f.tick(base+6*minute);
  const resumed=(await f.action('resume',{id:d.id,revision:paused.revision})).definition;
  assert.equal(resumed.nextAt,base+7*minute);
  await f.action('remove',{id:d.id,revision:resumed.revision});
  await f.tick(base+10*minute);
  const state=await f.list();
  assert.equal(state.definitions.length,0);
  assert.equal(state.runs.length,1);
  assert.equal(state.runs[0].status,'cancelled');
});

test('a ledger write error prevents dispatch, partial/corrupt ledgers cannot start empty',async()=>{
  const f=fixture();
  await f.save();
  f.failStorage();
  await assert.rejects(f.tick(base+minute),/DISK_ERROR/);
  assert.equal(f.launches.length,0);
  await assert.rejects(f.tick(base+minute),/SCHEDULE_STORAGE_UNAVAILABLE/);
  assert.throws(()=>fixture({extensions:{schedules:{version:1,definitions:[],runs:[{id:'invalid'}]}}}),/SCHEDULE_STATE_CORRUPT/);
});

test('legacy JSON, SQLite and the typed catalog round-trip every grant, receipt and extension',async()=>{
  const f=fixture({extensions:{existing:'preserved'}});
  const request=example({readOnly:false});
  const def=(await f.action('save',request)).definition;
  const run=await f.manual(def);
  f.done(run.id,{changedFiles:['q.txt'],outputs:[{name:'A',path:'D:/test/q.txt',status:'saved'}]});
  await f.tick(base+10);
  const current=await f.save({id:def.id,revision:def.revision,name:'Latest'});
  const state={version:1,users:{[owner.userId]:[{id:'root',summary:{id:'root',agentJobs:[{scheduleRunId:run.id}],other:{key:'value'}}}]},projects:[],...f.snapshot()};
  const dir=await mkdtemp(join(tmpdir(),'v1-schedule-'));
  const path=join(dir,'state.sqlite');
  const created=SqliteGatewayStore.open(path,'create');
  created.replace(state);
  created.close();
  const db=SqliteGatewayStore.open(path,'reopen');
  try{
    const catalog=new StateCatalog(db);
    const copy=fixture({extensions:catalog.extensions});
    assert.equal((await copy.list()).runs[0].execution.outputs[0].path,'D:/test/q.txt');
    assert.equal((await copy.action('save',request)).definition.revision,current.revision);
    catalog.save(catalog.projects);
    assert.deepEqual(db.read(),state);
  }finally{db.close();}
  // Pre-receipt ledgers can still recover the exact save key if a run
  // snapshot survived. A syntactically invalid new ledger must fail closed.
  const legacy=clean(f.snapshot());
  delete legacy.schedules.priorSaves;
  const restored=fixture({extensions:legacy});
  assert.equal((await restored.action('save',request)).definition.id,def.id);
  legacy.schedules.priorSaves=[{id:'not-a-definition'}];
  assert.throws(()=>fixture({extensions:legacy}),/SCHEDULE_STATE_CORRUPT/);
});

test('successful inference cannot outrun a pending or failed device output',async()=>{
  const f=fixture();
  const run=await f.manual(await f.save());
  f.done(run.id,{outputs:[{id:'saved',status:'saving'}]});
  await f.tick(base+10);
  assert.equal((await f.list()).runs[0].reason,'SCHEDULE_SAVING_OUTPUT');
  f.done(run.id,{outputs:[{id:'saved',status:'failed'}]});
  await f.tick(base+15);
  assert.equal((await f.list()).runs[0].status,'failed');
});

test('a lost save reply retried after edits and restart cannot create a second timer',async()=>{
  const first=fixture(),create=example();
  const initial=(await first.action('save',create)).definition;
  const edit=example({id:initial.id,revision:initial.revision,name:'Edited'});
  const updated=(await first.action('save',edit)).definition;
  const current=await first.save({id:updated.id,revision:updated.revision,name:'Current'});
  const restarted=fixture({extensions:first.snapshot()});
  for(const retry of [create,edit]){
    const reply=(await restarted.action('save',retry)).definition;
    assert.equal(reply.id,initial.id);
    assert.equal(reply.revision,current.revision);
    assert.equal(reply.name,'Current');
    assert(!JSON.stringify(reply).includes(retry.requestId));
    await assert.rejects(restarted.action('save',{...retry,prompt:'Changed'}),/SCHEDULE_REQUEST_CONFLICT/);
  }
  assert.equal((await restarted.list()).definitions.length,1);
  const another={...owner,userId:'second-owner'};
  const separate=(await restarted.action('save',{...create,enabled:false},another)).definition;
  assert.notEqual(separate.id,initial.id,'save keys must remain scoped to their owner and device');
  await restarted.tick(base+minute);
  assert.equal(restarted.launches.length,1);
  await restarted.action('remove',{id:current.id,revision:current.revision,running:'cancel'});
  const next=fixture({extensions:restarted.snapshot()});
  await next.action('save',create);
  assert.equal((await next.list()).definitions.length,0,'a removed timer must not be resurrected');
});

test('cancel after restart cannot turn a missing dispatch receipt into a confirmed stop',async()=>{
  const f=fixture();
  await f.save({missed:'queue'});
  await f.tick(base+minute);
  const snapshot=f.snapshot(),[lost]=snapshot.schedules.runs;
  // Crash after the admission commit but before the child receipt is saved.
  delete lost.execution;lost.status='starting';
  const restarted=fixture({extensions:snapshot});
  await restarted.tick(base+minute);
  assert.equal((await restarted.list()).runs[0].status,'unknown');
  const result=await restarted.action('cancel',{runId:lost.id});
  assert.equal(result.run.status,'unknown');
  await restarted.tick(base+2*minute);
  assert.equal(restarted.launches.length,0);
  await restarted.action('reconcile',{runId:lost.id,acknowledge:true});
  await restarted.tick(base+2*minute);
  assert.equal(restarted.launches.length,1);
  assert.notEqual(restarted.launches[0].id,lost.id);
});

test('marking an inbox item read publishes one durable change for other connected views',async()=>{
  const f=fixture(),record=await f.manual(await f.save());
  f.done(record.id);await f.tick(base+1);
  const before=f.events.length;
  await f.action('read',{runId:record.id});
  await f.action('read',{runId:record.id});
  assert.equal(f.snapshot().schedules.runs[0].unread,false);
  assert.equal(f.events.length,before+1);
});
