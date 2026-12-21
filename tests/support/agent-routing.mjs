// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Invoked by worker-routing-smoke.mjs --agents. Both Worker and device are protocol
// fixtures. The TLS gateway, admission, approval tickets and state store are real.
export async function checkAgentRouting({ a, b, emit, until, pass, agentRequests }) {
  const parent = (await a.request('conversation.create', { permissionMode: 'auto' })).thread.id;
  const catalog = () => a.request('model.list');
  const act = (action, params = {}) => a.request('agent.action', {threadId:parent, action, ...params});
  const wait = async (id, state) => {
    let record;
    await until(async () => {
      record = (await act('list')).records.find(r => r.id === id);
      if (record?.status === 'failed' && state !== 'failed') throw Error(JSON.stringify(record));
      return record?.status === state;
    }, `agent ${id} -> ${state}`);
    return record;
  };
  const tool = async (threadId, turnId, name, args, namespace) => {
    const id = randomUUID();
    const params = { threadId, turnId, tool: name, arguments: args, namespace };
    await emit(0, [{id, method:'item/tool/call', params}]);
    let response;
    await until(async () => {
      response = (await catalog()).responses.find(r => r.id === id);
      return !!response;
    }, `${name} response`);
    return response.result;
  };
  const prepare = (thread, turn, program, action, payload) => tool(thread, turn, 'prepare', {
    tool:'device_exec', arguments:{program, args:[action,JSON.stringify(payload)]},
  }, 'yuan_zhou_device_approval');
  const complete = (thread, turn, token, outcome) => tool(thread, turn, 'complete', {token, outcome}, 'yuan_zhou_device_approval');
  const read = r => JSON.parse(r.contentItems[0].text);
  const finish = (threadId, turnId, text) => emit(0,[{
    method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed',items:[{type:'agentMessage',text}]}}
  }]);

  await assert.rejects(b.request('agent.action', {threadId:parent,action:'list'}), /AGENT_OWNER_MISMATCH/);
  const first = {requestId:randomUUID(),task:'Investigate log ordering',role:'Reviewer',model:'review',readOnly:true};
  await assert.rejects(act('spawn',{...first,deviceId:'other-device'}), /AGENT_REQUEST_INVALID/);
  const parentTurn = (await a.request('conversation.turn.create', {threadId:parent,clientMessageId:randomUUID(),input:[{type:'text',text:'Delegate reviews'}]})).turn.id;
  const program = 'codexia.agents';
  const before = agentRequests.filter(m => m.payload.method === 'exec').length;
  const raw = await tool(parent,parentTurn,'device_exec',{program,args:['spawn',JSON.stringify(first)]});
  assert.equal(raw.success,false);
  const stale = await prepare(parent,'unknown-turn',program,'spawn',first);
  assert.equal(stale.success,false);
  const denied = read(await prepare(parent,parentTurn,program,'spawn',first));
  assert.equal((await complete(parent,parentTurn,denied.token,'denied')).success,false);
  assert.equal((await act('list')).records.length,0);
  const reviewed = read(await prepare(parent,parentTurn,program,'spawn',first));
  assert.equal(reviewed.mode,'auto');
  assert.equal(reviewed.action.tool,'agent.action');
  assert.equal((await act('list')).records.length,0,'prepare cannot start a child');
  const response = await complete(parent,parentTurn,reviewed.token,'approved');
  assert.equal(response.success,true,JSON.stringify(response));
  const one = read(response).id;
  assert.equal((await complete(parent,parentTurn,reviewed.token,'approved')).success,false);
  const child = await wait(one,'running');
  assert.equal(child.model,'review');
  assert.equal(child.permission,'auto');
  assert.equal(child.readOnly,true);
  assert.equal((await act('spawn',first)).id,one,'lost reply retry must not fork a second copy');
  await assert.rejects(act('spawn',{...first,task:'conflict'}), /AGENT_REQUEST_CONFLICT/);
  assert.equal(agentRequests.filter(m => m.payload.method === 'exec').length,before,'the coordinator never runs as an executable');
  pass('owner, fixed device, active parent, preparation, denial, one-use completion and task idempotency');

  const forbidden = await prepare(child.threadId,child.turnId,'powershell','run',{});
  assert.equal(forbidden.success,false);
  assert.match(forbidden.contentItems[0].text,/PLAN_MODE_READ_ONLY/);
  const readResult = await tool(child.threadId,child.turnId,'device_read_file',{path:'check.txt'});
  assert.equal(readResult.success,true,JSON.stringify(readResult));
  assert.equal(agentRequests.at(-1).payload.method,'read_file');
  assert.equal((await act('guide',{id:one,requestId:randomUUID(),message:'Include timestamps'})).id,one);
  await until(async () => (await catalog()).agentCalls.some(c => c.method === 'turn/steer' && c.params.expectedTurnId === child.turnId),'child steer targets its exact turn');
  const next = (await act('spawn',{...first,requestId:randomUUID(),role:'Implementer',readOnly:false})).id;
  await wait(next,'queued');
  assert((await act('wait')).next,'waiting parent receives an immediate queue snapshot');
  await finish(parent,parentTurn,'Finish parent turn to release the slot');
  const second = await wait(next,'running');
  assert.equal((await act('list')).records.filter(r=>r.status==='running').length,2);
  assert.notEqual(child.threadId, second.threadId);
  assert.equal(second.readOnly,false);
  pass('read-only child allows broker reads, blocks commands, accepts steering; parent yields, two admitted children run together');

  const preview = await act('list');
  await assert.rejects(a.request('conversation.archive',{threadId:parent}),/AGENT_IMPACT_CHANGED/);
  await assert.rejects(a.request('conversation.delete',{threadId:parent,agentImpact:preview.descendants}),/AGENT_HISTORY_BUSY/);
  await finish(child.threadId,child.turnId,'Reviewed timestamps');
  assert.equal((await wait(one,'completed')).result,'Reviewed timestamps');
  await assert.rejects(a.request('conversation.permissions.set',{threadId:child.threadId,permissionMode:'full'}), /AGENT_PERMISSION_CEILING/);
  await act('stopAll');
  await wait(next,'stopped');
  const report = await act('collect');
  assert.equal(report.unfinished,1);
  assert.equal(report.records.find(r=>r.id===one).result,'Reviewed timestamps');
  assert((await catalog()).agentCalls.some(c=>c.method==='turn/interrupt' && c.params.threadId===second.threadId));
  await a.request('conversation.archive',{threadId:parent,agentImpact:preview.descendants});
  await a.request('conversation.unarchive',{threadId:parent,agentImpact:preview.descendants});
  await a.request('conversation.delete',{threadId:parent,agentImpact:preview.descendants});
  const after = await catalog();
  assert(!after.deletes.includes(second.threadId));
  assert(!after.agentCalls.some(c=>c.params?.agentImpact),'platform confirmation metadata never reaches the Worker');
  await a.request('conversation.read',{threadId:child.threadId});
  await assert.rejects(a.request('conversation.permissions.set',{threadId:child.threadId,permissionMode:'full'}), /AGENT_PERMISSION_CEILING/);
  pass('group stop preserves completed reports; exact history preview; deleting the parent preserves independent child history and grant');
}
