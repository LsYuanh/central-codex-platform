// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { AgentOrchestrator, agentToolPayload, resolveAgentModel } from '../../services/central-gateway/dist/agent-orchestration.js';

const client = {userId:'alice',deviceId:'device-a'};
const root = 'parent';
const project = {id:'work',revision:4,folders:['D:/source']};
const reservation = (extra={}) => ({role:'Reviewer',task:'Review files',requestId:randomUUID(),...extra});
const turn = (id,status='completed',text='Output') => ({id,status,items:[{type:'agentMessage',text}]});

function fixture(overrides={}) {
  const summaries = new Map([[root,{id:root,deviceId:client.deviceId,deviceKey:'device-key',permissionMode:'auto',
    clientProject:project,remoteWorkspace:{deviceKey:'device-key'},agentModel:'inherited'}]]);
  const catalog = {threadSummaryById:summaries,threadOwnerById:new Map([[root,'alice']]),ownedThreadIdsByUser:new Map([['alice',new Set([root])]])};
  const calls = [], active = new Map(), ordered = [];
  let epochs = 'worker-a', next = 0;
  const host = {
    catalog, persist(){}, invalidate(){},
    async prepare() {
      const epoch = epochs;
      return {epoch,check:()=>{ if(epoch!==epochs)throw Error('WORKER_CHANGED'); }};
    },
    async model(_client,wanted) {return wanted ?? 'default';},
    async create() {return {threadId:'child-'+(++next),summary:{name:'QA'}};},
    async capacity(_owner,check) {check();},
    async submit(_client,input,check) {
      check();
      const {threadId,messageId,expectedTurnId,model} = input;
      const id = expectedTurnId ?? 'turn-'+(calls.length+1);
      calls.push(input);
      if (!expectedTurnId) orchestrator.dispatched(threadId,messageId,epochs,model);
      active.set(threadId,id);
      if (overrides.beforeAck) await overrides.beforeAck({orchestrator,input,epoch:epochs,id});
      return {turn:{id,status:'inProgress'}};
    },
    activeTurn:(_owner,id)=>active.get(id),
    busy:id=>active.has(id),
    approval:()=>false,
    fence:id=>ordered.push(['fence',id]),
    async interrupt(_owner,id) { ordered.push(['interrupt',id]); active.delete(id); },
    ...overrides,
  };
  const orchestrator = new AgentOrchestrator(host);
  const act = (action,body={},threadId=root) => orchestrator.action(client,{action,threadId,...body});
  const list = async () => (await act('list')).records;
  const spawn = async (extra={},threadId=root) => {
    const {id} = await act('spawn',reservation(extra),threadId);
    await tick();
    return (await list()).find(j=>j.id===id);
  };
  const finish = (record,state='completed') => {
    active.delete(record.threadId);
    orchestrator.event(record.threadId,epochs,'turn/completed',{turn:turn(record.turnId,state)});
  };
  return {orchestrator,host,summaries,calls,active,ordered,act,list,spawn,finish,changeEpoch(){epochs='worker-b';}};
}

test('agent tool routing is explicit, bound to the invoking Thread and cannot override the device', async () => {
  const parse = json => agentToolPayload('parent',{program:'codexia.agents',args:['list',json]});
  assert.deepEqual(parse('{}'),{threadId:'parent',action:'list'});
  for (const body of ['{','[]','{"threadId":"foreign"}','{"action":"spawn"}']) assert.throws(()=>parse(body),/AGENT_REQUEST_INVALID/);
  const {act,orchestrator,calls} = fixture();
  for (const extra of [{deviceId:'elsewhere'},{projectId:'fake'},{config:{}},{permissionMode:'full'},{readOnly:0}]) {
    await assert.rejects(act('spawn',reservation(extra)),/AGENT_REQUEST_INVALID/);
  }
  await assert.rejects(orchestrator.action({...client,userId:'bob'},parse('{}')),/AGENT_OWNER_MISMATCH/);
  // Archival needs an empty metadata preview for ordinary cross-device history.
  assert.deepEqual((await orchestrator.action({...client,deviceId:'other'},parse('{}'))).descendants,[]);
  await assert.rejects(orchestrator.action({...client,deviceId:'other'},{threadId:root,action:'spawn',...reservation()}),/AGENT_DEVICE_MISMATCH/);
  assert.equal(calls.length,0);
});

test('model catalog follows cursors, honors default and fails closed on unavailable models and cursor loops', async () => {
  const pages = async ({cursor}) => cursor ? {models:[{model:'actual',isDefault:true}]} : {data:[{id:'first'}],nextCursor:'2'};
  assert.equal(await resolveAgentModel(pages),'actual');
  assert.equal(await resolveAgentModel(pages,'first'),'first');
  await assert.rejects(resolveAgentModel(pages,'forged'), /AGENT_MODEL_UNAVAILABLE/);
  await assert.rejects(resolveAgentModel(async()=>({data:[],nextCursor:'repeated'})),/AGENT_MODEL_CATALOG_INVALID/);
});

test('multi-level identity, immutable project snapshot, role, model, permission ceiling and exact grouping', async () => {
  const {orchestrator,summaries,spawn,act,calls,list,ordered} = fixture();
  const child = await spawn({readOnly:false,role:'QA reviewer'});
  const nested = await spawn({},child.threadId);
  const sibling = await spawn({model:'selected',readOnly:false});
  assert.equal(nested.depth,2);
  assert.equal(nested.rootId,root);
  assert.equal(nested.parentId,child.threadId);
  assert.equal(calls[0].model,'inherited');
  assert.match(calls[0].text,/QA reviewer/);
  assert.equal(sibling.model,'selected');
  assert.deepEqual(summaries.get(nested.threadId).clientProject,project);
  assert.notEqual(summaries.get(nested.threadId).clientProject,project);
  assert.throws(()=>orchestrator.checkPermission(child.threadId,'full'),/AGENT_PERMISSION_CEILING/);
  assert.throws(()=>orchestrator.checkTurn(nested.threadId,'default'),/AGENT_READ_ONLY/);
  await assert.rejects(act('spawn',reservation({readOnly:false}),nested.threadId),/AGENT_READ_ONLY/);
  summaries.get(root).permissionMode = 'ask';
  assert.equal(orchestrator.policy(nested.threadId).permission,'ask');
  await act('stop',{id:child.id});
  await tick();
  assert.deepEqual(ordered.slice(0,2),[['fence',child.threadId],['fence',nested.threadId]]);
  assert.deepEqual((await list()).map(r=>r.status),['stopped','running','stopped']);
  summaries.get(nested.threadId).clientProject.revision++;
  assert.throws(()=>orchestrator.policy(nested.threadId),/AGENT_RELATION_INVALID/);
  assert.throws(()=>orchestrator.lockHistory('alice',root,[]),/AGENT_RELATION_INVALID/);
});

test('completion before receipt only resolves the exact turn from the same epoch',async () => {
  const {spawn,orchestrator,list} = fixture({beforeAck({orchestrator,input,epoch,id}){
    const emit = (generation,tid,text)=>orchestrator.event(input.threadId,generation,'turn/completed',{turn:turn(tid,'completed',text)});
    emit(epoch,id,'Matched');
    emit(epoch,'prior','Wrong turn');
    emit('other',id,'Wrong worker');
  }});
  const child = await spawn();
  assert.equal(child.status,'completed');
  assert.equal(child.result,'Matched');
  orchestrator.event(child.threadId,'worker-a','turn/completed',{turn:turn(child.turnId,'failed','Late')});
  assert.equal((await list())[0].status,'completed');
});

test('late native Thread after Stop is recorded, but never starts a Turn',async () => {
  const late = Promise.withResolvers();
  const {act,orchestrator,calls,list} = fixture({create:()=>late.promise});
  await act('spawn',reservation());
  await tick();
  await act('stopAll');
  assert.throws(()=>orchestrator.lockHistory('alice',root,[]),/AGENT_HISTORY_BUSY/);
  late.resolve({threadId:'late-thread',summary:{}});
  await tick();
  assert.equal((await list())[0].threadId,'late-thread');
  assert.equal((await list())[0].status,'stopped');
  assert.equal(calls.length,0);
});

test('a queued child rechecks the Worker generation and never inherits a replacement Worker silently', async () => {
  const gate=Promise.withResolvers();
  const {spawn,list,changeEpoch,calls}=fixture({capacity:()=>gate.promise});
  const child=await spawn();
  assert.equal(child.status,'queued');
  changeEpoch();
  gate.resolve();
  await tick();
  assert.equal(calls.length,0);
  assert.equal((await list())[0].status,'failed');
  assert.equal((await list())[0].error,'WORKER_CHANGED');
});

test('Worker loss and restart keep orphaned jobs discoverable, never replay and only trust exact terminal history',async () => {
  const {spawn,orchestrator,host,calls,list}=fixture();
  const first=await spawn(),second=await spawn();
  orchestrator.lostWorker('alice');
  assert((await list()).every(r=>r.status==='orphaned'));
  const restarted=new AgentOrchestrator(host);
  restarted.history(first.threadId,[turn('other','completed','Wrong')]);
  restarted.history(second.threadId,[turn(second.turnId,'completed','Verified')]);
  const snapshot=await restarted.action(client,{action:'collect',threadId:root});
  assert.equal(snapshot.records[0].status,'orphaned');
  assert.equal(snapshot.records[1].result,'Verified');
  assert.equal(snapshot.unfinished,1);
  assert.equal(calls.length,2);
});

test('group history preview is checked again at mutation, detach preserves nested grants without cascading',async () => {
  const {spawn,act,orchestrator,finish,summaries}=fixture();
  const child=await spawn({readOnly:false}),nested=await spawn({},child.threadId);
  finish(child);
  finish(nested);
  const {descendants}=await act('list');
  assert.throws(()=>orchestrator.lockHistory('alice',root,descendants.slice(1)),/AGENT_IMPACT_CHANGED/);
  const unlock=orchestrator.lockHistory('alice',root,descendants);
  await assert.rejects(act('spawn',reservation()),/AGENT_HISTORY_BUSY/);
  orchestrator.detach(root,'alice');
  unlock();
  summaries.delete(root);
  assert.equal(orchestrator.policy(nested.threadId).rootId,child.threadId);
  assert.throws(()=>orchestrator.checkPermission(child.threadId,'full'),/AGENT_PERMISSION_CEILING/);
  assert.equal((await act('list',{},child.threadId)).records.length,1);
});

test('a failed child is reported with a cause and can be guided with a deduplicated new turn', async () => {
  const {spawn,act,calls,list,finish} = fixture();
  const child = await spawn();
  finish(child,'failed');
  assert.equal((await list())[0].error,'AGENT_TURN_FAILED');
  const guide = {id:child.id,message:'Inspect this failure',requestId:randomUUID()};
  await act('guide',guide);
  await tick();
  await act('guide',guide);
  await assert.rejects(act('guide',{...guide,message:'other'}),/AGENT_REQUEST_CONFLICT/);
  assert.equal(calls.length,2);
  assert.equal((await list())[0].status,'running');
  assert.notEqual((await list())[0].turnId,child.turnId);
});

test('Stop supersedes an earlier approval and an in-progress delegation preflight',async () => {
  const gate = Promise.withResolvers();
  const {act,list,orchestrator,calls} = fixture({prepare:()=>gate.promise});
  const oldReview = orchestrator.stopGuard(root);
  const submitting = act('spawn',reservation());
  await act('stopAll');
  assert.throws(oldReview,/AGENT_CANCELLED/);
  gate.resolve({epoch:'worker-a',check(){}});
  await assert.rejects(submitting,/AGENT_CANCELLED/);
  assert.equal(calls.length,0);
  assert.deepEqual(await list(),[]);
});

test('late tools and stale receipts cannot reactivate an unconfirmed interruption',async () => {
  const {act,spawn,list,orchestrator,calls} = fixture({async interrupt(){}});
  const child = await spawn();
  orchestrator.checkTool(child.threadId,'worker-a',child.turnId);
  await act('stop',{id:child.id});
  await tick();
  assert.equal((await list())[0].status,'unknown');
  orchestrator.acknowledge(child.threadId,calls[0].messageId,child.turnId,'inProgress');
  assert.throws(()=>orchestrator.checkTool(child.threadId,'worker-a',child.turnId),/AGENT_TURN_NOT_ADMITTED/);
  orchestrator.event(child.threadId,'worker-a','turn/completed',{turn:turn(child.turnId,'interrupted')});
  assert.equal((await list())[0].status,'stopped');
});

test('a finished Turn with a yielded device command stays visible and cancellable without losing its report',async () => {
  let pending=true;
  const {act,spawn,list,finish,ordered}=fixture({devicePending:()=>pending,busy:()=>pending,async checkDevice(){pending=false;}});
  const child=await spawn();
  finish(child);
  assert.equal((await list())[0].devicePending,true);
  await act('stop',{id:child.id});
  assert.deepEqual(ordered,[['fence',child.threadId]]);
  const report = await act('collect');
  assert.equal(report.records[0].result,'Output');
  assert.equal(report.records[0].status,'completed');
  assert.equal(report.unfinished,0);
});

test('a scheduled child revalidates its own grant after queuing and is independent of unrelated foreground cancellation',async()=>{
  const gate=Promise.withResolvers();
  const {orchestrator,list,calls,ordered}=fixture({capacity:()=>gate.promise});
  let granted=true;
  const delegate=runId=>orchestrator.action(client,{threadId:root,action:'spawn',...reservation({requestId:'schedule-'+runId,readOnly:false})},
    ()=>{if(!granted)throw Error('REVOKED');},{runId,permission:'ask',skills:[{id:'fixture',revision:2}]});
  await delegate('case-one');
  await tick();
  orchestrator.stopChildren('alice',root,undefined,true);
  assert.equal(ordered.length,0);
  granted=false;
  gate.resolve();
  await tick();
  assert.equal(calls.length,0);
  assert.equal((await list())[0].error,'REVOKED');
  granted=true;
  await delegate('case-two');
  await tick();
  assert.deepEqual(calls[0].skills,[{id:'fixture',revision:2}]);
  assert.equal((await list())[1].permission,'ask');
  orchestrator.cancelScheduled('alice',root,'case-two');
  await tick();
  assert.equal(orchestrator.scheduled('alice',root,'case-two').status,'stopped');
});

test('a delayed schedule cancellation cannot stop a later guided turn in the same child',async()=>{
  const {orchestrator,list,ordered,finish,act,active}=fixture();
  const runId='delayed-stop';
  await orchestrator.action(client,{threadId:root,action:'spawn',...reservation({requestId:'schedule-'+runId})},
    ()=>{}, {runId,permission:'ask',skills:[]});
  await tick();
  const [child]=await list();
  finish(child);
  await act('guide',{id:child.id,message:'Follow-up by the user',requestId:randomUUID()});
  await tick();
  const [followUp]=await list();
  assert.equal(followUp.status,'running');
  assert.notEqual(followUp.turnId,child.turnId);
  orchestrator.cancelScheduled(client.userId,root,runId);
  await tick();
  assert.deepEqual(ordered,[]);
  assert.equal(active.get(child.threadId),followUp.turnId);
  assert.equal(orchestrator.scheduled(client.userId,root,runId).turnId,child.turnId);
  await act('stop',{id:child.id});
  await tick();
  assert.deepEqual(ordered.map(item=>item[0]),['fence','interrupt']);
});
