// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {AGENTRPC_MESSAGE_TYPES,AGENTRPC_METHODS,createEnvelope,validCapabilityReport,validateEnvelope} from '@central-codex-spike/agentrpc-types';
import {CapabilityCatalog,operation,modelInput,workbenchInstructions} from '../../services/central-gateway/dist/capability-catalog.js';
import {startV1Agent} from '../support/v1-agent.mjs';
const report={revision:1,features:[
  {id:'git',version:1,operations:['inspect','push','ci','other'],unavailable:{ci:'GH_MISSING'}},
  {id:'terminal',version:1,operations:['read','write']},
  {id:'unreviewed',version:1,operations:['exec']},
]};
const config={userId:'one',deviceId:'pc',session:'socket',connected:true,authenticated:true,policy:true,report,worker:false,plans:false,skills:false,images:false};
const command={family:'git',action:'inspect',params:{path:'.'},operationId:randomUUID()};

test('agent methods and messages match reviewed JSON Schema',async()=>{
  const schema=JSON.parse(await readFile('packages/agentrpc-types/schema/agentrpc-v1.schema.json','utf8'));
  assert.deepEqual(new Set(schema.properties.type.enum),new Set(AGENTRPC_MESSAGE_TYPES));
  const row=schema.allOf.find(item=>item.if.properties.type.const==='agent.request');
  assert.deepEqual(new Set(row.then.properties.payload.properties.method.enum),new Set(AGENTRPC_METHODS));
  assert(!validateEnvelope(createEnvelope('agent.capabilities',report)));
  for (const bad of [{...report,revision:0},{...report,features:[...report.features,report.features[0]]},
    {revision:2,features:[{id:'git',version:1,operations:['list','list']}]},
    {revision:1,features:[{id:'fake',version:1,operations:[],unavailable:{read:'bad'}}]}]) {
    assert(validateEnvelope(createEnvelope('agent.capabilities',bad)));
  }
});
test('device-only actions need no Worker, unsupported, untrusted and stale actions fail closed',()=>{
  const registry=new CapabilityCatalog(), client={};
  const original=registry.snapshot(client,config);
  const input={...command,revision:original.revision};
  assert.equal(registry.snapshot(client,config).revision,original.revision);
  assert.equal(operation(original,input,'desktop',true).risk,'read');
  for(const change of [{action:'other'},{family:'__proto__'},{action:'ci'},{params:{__sessionOwner:'forged'}},
    {action:'push'},{family:'unreviewed',action:'exec'}])
    assert.throws(()=>operation(original,{...input,...change},'desktop',false));
  const accepted={...input,action:'push',params:{confirmed:true}};
  assert.throws(()=>operation(original,accepted,'desktop',true),/PLAN_MODE/);
  assert.equal(operation(original,accepted,'desktop',false).risk,'confirm');
  const renewal=registry.snapshot(client,{...config,session:'new'});
  assert(renewal.generation>original.generation);
  assert.throws(()=>operation(renewal,input,'desktop',false),/CAPABILITIES_CHANGED/);
  for (const extra of [{authenticated:false},{connected:false},{report:undefined},{policy:false}]) {
    const v=registry.snapshot(client,{...config,...extra});
    assert.throws(()=>operation(v,{...accepted,revision:v.revision},'desktop',false));
  }
});
test('model cannot set own approval, impersonate the UI terminal, or register arbitrary tools',()=>{
  const a=new CapabilityCatalog().snapshot({},config);
  const request=modelInput(['git','push','{"confirmed":true,"path":"."}']);
  const parsed=operation(a,request,'model',false);
  assert.equal(parsed.params.confirmed,undefined);
  assert.equal(parsed.risk,'confirm');
  assert.throws(()=>operation(a,{family:'terminal',action:'read'},'model',false));
  assert.doesNotMatch(workbenchInstructions(report),/terminal|unreviewed|other|ci,/);
});
test('computer use needs a compatible Agent and typed interactive model operation',()=>{
  const capabilities=operations=>({revision:1,features:[{id:'computer',version:1,operations}]});
  const legacy=capabilities(['start','status','heartbeat','invoke','stop']);
  const modern=capabilities([...legacy.features[0].operations,'useApp','finish','click','move','drag','type','press','scroll']);
  assert.doesNotMatch(workbenchInstructions(legacy),/useApp|@电脑/);
  assert.match(workbenchInstructions(modern),/useApp/);
  const snapshot=report=>new CapabilityCatalog().snapshot({},{...config,report,worker:true});
  const current=snapshot(modern);
  const operationFor=action=>({family:'computer',action,params:{confirmed:true},operationId:randomUUID(),revision:current.revision});
  for(const action of ['useApp','click','move','drag','type','press','scroll','finish']){
    const input=operationFor(action);
    assert.throws(()=>operation(snapshot(legacy),input,'model',false));
    assert.throws(()=>operation(current,input,'desktop',false),/TURN_REQUIRED/);
    assert.throws(()=>operation(current,input,'model',true),/PLAN_MODE/);
    assert.equal(operation(current,input,'model',false).params.confirmed,undefined);
  }
  for(const name of ['heartbeat','start','stop','permissions','revoke','activity','stopTask','review']){
    assert.throws(()=>operation(current,operationFor(name),'model',false));
  }
  assert.throws(()=>operation(current,{...operationFor('useApp'),params:{__computerTurn:'fake'}},'model',false),/RESERVED/);
});
test('real Local Agent capability report and ownership validation',async()=>{
  const agent=await startV1Agent();
  try {
    assert(validCapabilityReport(agent.report));
    const view=new CapabilityCatalog().snapshot({},{...config,report:agent.report});
    for (const family of agent.report.features) {
      const feature=view.capabilities.find(f=>f.id===family.id);
      assert(feature,family.id);
      assert.deepEqual(new Set([...feature.operations,...Object.keys(feature.unavailable)]),new Set(family.operations));
    }
    await assert.rejects(agent.call('files','inspect',{path:'.'},{override:{__threadId:'other'}}),/OWNER_MISMATCH/);
    await assert.rejects(agent.call('files','inspect',{path:'.'},{override:{__remoteWorkspace:{}}}),/BINDING_MISMATCH/);
    assert.equal((await agent.call('files','inspect',{path:'.'})).source,'client');
  }finally{await agent.close();}
});

test('a model can discover active components without seeing local installation or authorization data',async()=>{
  const {modelExtensionCatalog}=await import('../../services/central-gateway/dist/capability-catalog.js');
  const active={id:'unit',version:'1',revision:'hash',source:'private',enabled:true,previous:'private',
    servers:[{name:'echo',transport:'stdio',env:['private'],credentialSlot:'private',command:'private',url:'private'}],skills:['guide']};
  const result=modelExtensionCatalog({scope:'private',catalogRevision:2,packages:[active,{...active,enabled:false},{...active,error:'broken'}]});
  assert.deepEqual(result,{catalogRevision:2,packages:[{id:'unit',version:'1',revision:'hash',servers:[{name:'echo',transport:'stdio'}],skills:['guide']}]});
  assert.doesNotMatch(workbenchInstructions(report),/For artifacts|enabled extensions/);
  assert.throws(()=>modelExtensionCatalog(null),/PLUGIN_CATALOG_INVALID/);
});
